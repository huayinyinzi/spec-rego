// L020-base-virtual: Virtual over base documents: base data and rules under one path, merged.

import { writtenKey } from '../compiler/modules.js';
import { Env } from '../core/env.js';
import { CODES, regoError } from '../core/errors.js';
import { evaluate, intercept } from '../core/eval.js';
import { defineHook } from '../core/registry.js';
import { refPathText } from '../core/text.js';
import { EMPTY_OBJECT, compare, equal, isArray, isNumber, isObject, isString, keyOf, objectOf, setOf } from '../core/value.js';
import { baseStep, valueStep, walkWithStep } from './eval/lookup.js';

const bypassRefs = new WeakSet();
const pkgNodesCache = new WeakMap();

function packageNodesOf(program) {
  let set = pkgNodesCache.get(program.tree);
  if (set !== undefined) return set;
  set = new Set([program.tree]);
  for (const mod of program.modules) {
    let cur = program.tree;
    for (const seg of mod.package.path) {
      cur = cur?.children.get(writtenKey(seg.value));
      if (cur === undefined) break;
      set.add(cur);
    }
  }
  pkgNodesCache.set(program.tree, set);
  return set;
}

function makeGroundRef(path) {
  return {
    kind: 'Ref',
    text: refPathText(path),
    head: { kind: 'Var', name: 'data', text: 'data' },
    path: path.map((v) => ({ kind: 'Scalar', value: v, text: '' })),
  };
}

function evalBypassRef(path, ctx) {
  const ref = makeGroundRef(path);
  bypassRefs.add(ref);
  for (const [val] of evaluate(ref, Env.of(ctx))) return val;
  return undefined;
}

function emptyResult(base, node, ctx) {
  if (base !== undefined) return base;
  const materializes = node.children.size > 0 || packageNodesOf(ctx.program).has(node);
  return materializes ? EMPTY_OBJECT : undefined;
}

function entriesMap(obj) {
  const byKey = new Map();
  if (isObject(obj)) for (const [k, v] of obj.entries()) byKey.set(keyOf(k), [k, v]);
  return byKey;
}

function deepMerge(a, b) {
  if (equal(a, b)) return a;
  if (!isObject(a) || !isObject(b)) {
    throw regoError(CODES.evalConflict, 'object keys must be unique');
  }
  const byKey = entriesMap(a);
  for (const [k, v] of b.entries()) {
    const id = keyOf(k);
    byKey.set(id, byKey.has(id) ? [byKey.get(id)[0], deepMerge(byKey.get(id)[1], v)] : [k, v]);
  }
  return objectOf([...byKey.values()]);
}

function mergeIntoRuleObject(ruleVal, node, ctx) {
  const byKey = entriesMap(ruleVal);
  for (const child of node.children.values()) {
    const childVal = mergeNode(undefined, child, ctx);
    if (childVal === undefined) continue;
    const id = keyOf(child.key);
    if (byKey.has(id)) {
      byKey.set(id, [byKey.get(id)[0], deepMerge(byKey.get(id)[1], childVal)]);
    } else {
      byKey.set(id, [child.key, childVal]);
    }
  }
  return objectOf([...byKey.values()]);
}

function mergeChildren(base, node, ctx) {
  if (node.children.size === 0) return emptyResult(base, node, ctx);
  const byKey = entriesMap(base);
  for (const child of node.children.values()) {
    const id = keyOf(child.key);
    const baseChild = isObject(base) ? base.get(child.key) : undefined;
    const merged = mergeNode(baseChild, child, ctx);
    if (merged !== undefined) {
      byKey.set(id, [byKey.get(id)?.[0] ?? child.key, merged]);
    }
  }
  if (byKey.size === 0) return emptyResult(base, node, ctx);
  return objectOf([...byKey.values()]);
}

function mergeNode(base, node, ctx) {
  if (node.rules !== null) {
    if (node.rules.kind === 'function') return base;
    const ruleVal = evalBypassRef(node.path, ctx);
    if (ruleVal === undefined) {
      if (node.rules.kind === 'object' || node.rules.kind === 'ref') {
        return node.children.size > 0 ? mergeChildren(undefined, node, ctx) : EMPTY_OBJECT;
      }
      return node.rules.kind === 'set' ? setOf([]) : base;
    }
    if (node.children.size > 0 && isObject(ruleVal)) return mergeIntoRuleObject(ruleVal, node, ctx);
    return ruleVal;
  }
  return mergeChildren(base, node, ctx);
}

function mergedKeys(base, node) {
  const baseKeys = isObject(base) ? [...base.keys()].sort(compare) : [];
  const seen = new Set(baseKeys.map(keyOf));
  const virtualKeys = [...node.children.values()].map((c) => c.key)
    .filter((k) => !seen.has(keyOf(k))).sort(compare);
  return [...baseKeys, ...virtualKeys];
}

function stepData(node, base, key, path, idx, env) {
  const child = node.children.get(writtenKey(key));
  const baseChild = base !== undefined ? baseStep(base, key) : undefined;
  return walkData(path, idx + 1, child, baseChild, env);
}

function* walkRuleNode(node, base, path, idx, env) {
  const rs = node.rules;
  if (rs.kind === 'function') {
    if (base !== undefined) yield* walkWithStep(base, path, idx, env, baseStep);
    return;
  }
  if ((rs.kind === 'object' || rs.kind === 'ref') && idx < path.length) {
    const seg = path[idx];
    if (!(seg.kind === 'Var' && !env.isBound(seg.name))) {
      for (const [k, e] of evaluate(seg, env)) {
        // Evaluate the whole remaining ground ref at once: a targeted lookup under an object
        // rule must not raise conflicts on sibling keys (L018), which a prefix lookup would.
        const rest = path.slice(idx + 1);
        const ground = rest.every((s) => s.kind === 'Scalar' || (s.kind === 'Var' && e.isBound(s.name)));
        if (ground) {
          const keys = rest.map((s) => (s.kind === 'Scalar' ? s.value : e.lookup(s.name)));
          const hit = evalBypassRef([...node.path, k, ...keys], e.ctx);
          if (hit !== undefined) { yield [hit, e]; continue; }
        } else {
          const hit = evalBypassRef([...node.path, k], e.ctx);
          if (hit !== undefined) { yield* walkWithStep(hit, path, idx + 1, e, valueStep); continue; }
        }
        yield* stepData(node, base, k, path, idx, e);
      }
      return;
    }
  }
  let ruleVal = evalBypassRef(node.path, env.ctx);
  if (ruleVal !== undefined) {
    if (node.children.size > 0 && isObject(ruleVal)) ruleVal = mergeIntoRuleObject(ruleVal, node, env.ctx);
    yield* walkWithStep(ruleVal, path, idx, env, valueStep);
  }
}

function* walkData(path, idx, node, base, env) {
  if (node?.rules === null && idx === path.length) {
    const doc = merge(base, node, env.ctx);
    if (doc !== undefined) yield [doc, env];
  } else if (node === undefined || (node.rules === null && node.children.size === 0)) {
    yield* walkWithStep(base, path, idx, env, baseStep);
  } else if (node.rules !== null) {
    yield* walkRuleNode(node, base, path, idx, env);
  } else {
    const seg = path[idx];
    const keys = seg.kind === 'Var' && !env.isBound(seg.name)
      ? mergedKeys(base, node).map((k) => [k, env.bind(seg.name, k)])
      : evaluate(seg, env);
    for (const [k, e] of keys) yield* stepData(node, base, k, path, idx, e);
  }
}


const conflictCache = new WeakMap();

function rulePath(mod, rule) {
  const path = mod.package.path.map((s) => s.value);
  path.push(rule.ref.head.name);
  for (const seg of rule.ref.path) {
    if (seg.kind !== 'Scalar') break;
    path.push(seg.value);
  }
  return path;
}

function baseConflictAt(base, path, isFunction) {
  let cur = base;
  for (const seg of path) {
    if (cur === undefined) return false;
    if (isArray(cur)) {
      if (isString(seg)) return true;
      const idx = isNumber(seg) ? Number(seg.text) : NaN;
      cur = Number.isInteger(idx) && idx >= 0 && idx < cur.length ? cur[idx] : undefined;
    } else if (isObject(cur)) {
      cur = isString(seg) ? cur.get(seg) : undefined;
    } else {
      return isFunction;
    }
  }
  return isFunction && cur !== undefined;
}

/** OPA's compile-time conflicting-rule error for function paths and rules under a base array. */
function checkBaseConflicts(ctx) {
  let byData = conflictCache.get(ctx.program);
  if (byData === undefined) { byData = new WeakMap(); conflictCache.set(ctx.program, byData); }
  if (byData.has(ctx.data)) {
    const found = byData.get(ctx.data);
    if (found !== null) throw regoError(CODES.compile, found);
    return;
  }
  let found = null;
  const ordered = ctx.program.modules.map((mod, idx) => ({ mod, name: `module-${idx}.rego` }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set();
  for (const { mod } of ordered) {
    for (const rule of mod.rules) {
      const path = rulePath(mod, rule);
      const dedupe = path.map(writtenKey).join('/');
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      if (baseConflictAt(ctx.data, path, rule.kind === 'function')) {
        found = `conflicting rule for data path ${path.map((s) => (isNumber(s) ? s.text : String(s))).join('/')} found`;
        break;
      }
    }
    if (found !== null) break;
  }
  byData.set(ctx.data, found);
  if (found !== null) throw regoError(CODES.compile, found);
}

/** The node's virtual document deep-merged over the base document `base`. */
function merge(base, node, ctx) {
  checkBaseConflicts(ctx);
  return mergeNode(base, node, ctx);
}

function walkDataRef(term, env) {
  if (bypassRefs.has(term)) return null;
  checkBaseConflicts(env.ctx);
  return walkData(term.path, 0, env.ctx.program.tree, env.ctx.data, env);
}

merge.walk = walkDataRef;

defineHook('merge', merge);

// A data ref is read through the merge walk: base data and rules under one path, deep-merged. Refs the walk
// declines (null) fall through to the core's own ref evaluation.
intercept('node', 'Ref', (term, env, next) => {
  if (term.head.kind === 'Var' && term.head.name === 'data' && env.lookup('data') === undefined) {
    const res = walkDataRef(term, env);
    if (res !== undefined && res !== null) return res;
  }
  return next();
});
