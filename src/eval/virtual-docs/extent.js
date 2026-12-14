// Virtual document extent calculation and rule-set dispatch for L019-virtual-docs.

import { writtenKey } from '../../compiler/modules.js';
import { Env } from '../../core/env.js';
import { CODES, regoError } from '../../core/errors.js';
import { first } from '../../core/eval.js';
import { hookOf, ruleOf } from '../../core/registry.js';
import { refPathText, textOf } from '../../core/text.js';
import { EMPTY_OBJECT, compare, equal, isObject, keyOf, objectOf } from '../../core/value.js';

const pkgPathsCache = new WeakMap();
const extentCache = new WeakMap();
const activeDirectRefs = new Set();

function packagePathSet(program) {
  let set = pkgPathsCache.get(program);
  if (set !== undefined) return set;
  set = new Set(['']);
  for (const mod of program.modules ?? []) {
    const segs = mod.package.path.map((s) => writtenKey(s.value));
    for (let i = 1; i <= segs.length; i += 1) {
      set.add(segs.slice(0, i).join('/'));
    }
  }
  pkgPathsCache.set(program, set);
  return set;
}

export function isPackageNode(node, ctx) {
  return packagePathSet(ctx.program).has(node.path.map(writtenKey).join('/'));
}

export function isDirectRefActive(pathKey) {
  return activeDirectRefs.has(pathKey);
}

function makeGroundDataRef(path) {
  return {
    kind: 'Ref',
    text: refPathText(path),
    head: { kind: 'Var', name: 'data', text: 'data' },
    path: path.map((v) => ({ kind: 'Scalar', value: v, text: textOf(v) })),
  };
}

function firstFromPrev(prevRef, ref, ctx) {
  const it = prevRef(ref, Env.of(ctx))[Symbol.iterator]();
  const step = it.next();
  it.return?.();
  return step.done ? undefined : step.value[0];
}

function evalViaRefChain(path, ctx, prevRef) {
  const ref = makeGroundDataRef(path);
  const pathKey = path.map(writtenKey).join('/');
  if (activeDirectRefs.has(pathKey)) return firstFromPrev(prevRef, ref, ctx);
  activeDirectRefs.add(pathKey);
  try {
    const hit = first(ref, Env.of(ctx));
    return hit === undefined ? undefined : hit[0];
  } finally {
    activeDirectRefs.delete(pathKey);
  }
}

function evalRuleSetValue(rs, ctx, prevRef) {
  // Complete rules go through the Ref chain: the registered value evaluator
  // (L007) does not evaluate else chains, the chain below does.
  const entry = rs.kind === 'complete' ? undefined : ruleOf(rs.kind);
  if (entry !== undefined) {
    try {
      if (typeof entry.value === 'function') return entry.value(rs, ctx);
      if (typeof entry === 'function') return entry(rs, ctx);
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  return evalViaRefChain(rs.path, ctx, prevRef);
}

export function evalObjectKeyLookup(rs, key, ctx, prevRef) {
  const entry = ruleOf('object');
  if (typeof entry?.lookup === 'function') {
    try {
      return entry.lookup(rs, key, ctx);
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  return evalViaRefChain([...rs.path, key], ctx, prevRef);
}

function mergeObjectEntries(primary, secondary) {
  if (secondary.size === 0) return primary;
  const byKey = new Map();
  for (const [k, v] of primary.entries()) byKey.set(keyOf(k), [k, v]);
  for (const [id, [k, v]] of secondary.entries()) {
    if (byKey.has(id)) {
      if (!equal(byKey.get(id)[1], v)) {
        throw regoError(CODES.evalConflict, 'object keys must be unique');
      }
    } else {
      byKey.set(id, [k, v]);
    }
  }
  return objectOf([...byKey.values()]);
}

function cacheFor(ctx) {
  let map = extentCache.get(ctx);
  if (map === undefined) {
    map = new Map();
    extentCache.set(ctx, map);
  }
  return map;
}

function collectChildDocs(node, ctx, prevRef) {
  const children = [...node.children.values()].sort((a, b) => compare(a.key, b.key));
  const byKey = new Map();
  for (const child of children) {
    const val = nodeExtentValue(child, ctx, prevRef);
    if (val === undefined) continue;
    const id = keyOf(child.key);
    if (byKey.has(id)) {
      if (!equal(byKey.get(id)[1], val)) {
        throw regoError(CODES.evalConflict, 'object keys must be unique');
      }
    } else {
      byKey.set(id, [child.key, val]);
    }
  }
  return byKey;
}

export function nodeExtentValue(node, ctx, prevRef) {
  if (node === undefined || node === null) return undefined;
  if (node.rules !== null) {
    if (node.rules.kind === 'function') return undefined;
    const val = evalRuleSetValue(node.rules, ctx, prevRef);
    if (node.rules.kind === 'object' && node.children.size > 0 && isObject(val)) {
      return mergeObjectEntries(val, collectChildDocs(node, ctx, prevRef));
    }
    return val;
  }
  return computeExtent(node, ctx, prevRef);
}

export function computeExtent(node, ctx, prevRef) {
  if (node === undefined || node === null) return undefined;
  if (node.rules !== null) return nodeExtentValue(node, ctx, prevRef);
  const cache = cacheFor(ctx);
  if (cache.has(node)) return cache.get(node);
  const byKey = collectChildDocs(node, ctx, prevRef);
  // A rule-less tree node always materializes: packages and intermediate prefixes
  // alike are {} when every rule below is undefined or a function (OPA extent).
  const result = byKey.size === 0 ? EMPTY_OBJECT : objectOf([...byKey.values()]);
  cache.set(node, result);
  return result;
}

// Shallow (1-level) base merge preserves the L020-base-virtual isolation boundary when L020 is a stub.
function shallowMerge(base, ext) {
  if (ext === undefined) return base;
  if (!isObject(base) || !isObject(ext)) return isObject(ext) && ext.size === 0 ? base : ext;
  const pairs = [...base.entries()];
  for (const [k, v] of ext.entries()) {
    const prev = base.get(k);
    const keepPrev = prev !== undefined && !isObject(prev) && isObject(v) && v.size === 0;
    pairs.push([k, keepPrev ? prev : v]);
  }
  return objectOf(pairs);
}

export function mergeWithBase(base, node, ext, ctx) {
  const mergeHook = hookOf('merge');
  if (mergeHook !== undefined) {
    try {
      return mergeHook(base, node, ctx);
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  return shallowMerge(base, ext);
}
