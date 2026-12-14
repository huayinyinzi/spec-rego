// Rule-tree reference walker for L019-virtual-docs: extents, variable-segment iteration, and dynamic dispatch.

import { writtenKey } from '../../compiler/modules.js';
import { CODES, regoError } from '../../core/errors.js';
import { evaluate } from '../../core/eval.js';
import { isInteger, num, toBigInt } from '../../core/number.js';
import { compare, equal, isArray, isNumber, isObject, isSet, isString, keyOf } from '../../core/value.js';
import { computeExtent, evalObjectKeyLookup, mergeWithBase, nodeExtentValue } from './extent.js';

const EXP_RE = /[eE]/;
const INT_STR_RE = /^([+-]?)(?:([0-9]+)(?:\.0*)?|\.0+)$/;

function indexOfBaseArray(key, len) {
  if (isNumber(key)) {
    if (EXP_RE.test(key.text) || !isInteger(key)) return -1;
    const n = toBigInt(key);
    return n !== null && n >= 0n && n < BigInt(len) ? Number(n) : -1;
  }
  if (!isString(key)) return -1;
  const m = INT_STR_RE.exec(key);
  if (m === null) return -1;
  const mag = BigInt(m[2] ?? '0');
  const n = m[1] === '-' ? -mag : mag;
  return n >= 0n && n < BigInt(len) ? Number(n) : -1;
}

function stepBase(doc, key) {
  if (isArray(doc)) {
    const i = indexOfBaseArray(key, doc.length);
    return i >= 0 ? doc[i] : undefined;
  }
  if (isObject(doc)) {
    if (isString(key)) return doc.get(key);
    if (isNumber(key)) return doc.get(key.text);
  }
  return undefined;
}

function stepValue(val, key) {
  if (isArray(val)) {
    if (!isNumber(key) || EXP_RE.test(key.text) || !isInteger(key)) return undefined;
    const n = toBigInt(key);
    return n !== null && n >= 0n && n < BigInt(val.length) ? val[Number(n)] : undefined;
  }
  if (isObject(val)) return val.get(key);
  if (isSet(val)) return val.has(key) ? key : undefined;
  return undefined;
}

function pairListOf(val) {
  if (isObject(val)) return val.entries();
  if (isArray(val)) return val.map((item, idx) => [num(idx), item]);
  if (isSet(val)) return val.values().map((item) => [item, item]);
  return [];
}

function* walkContainer(val, path, idx, env, stepFn) {
  if (val === undefined) return;
  if (idx >= path.length) {
    yield [val, env];
    return;
  }
  const seg = path[idx];
  const isUnbound = seg.kind === 'Var' && !env.isBound(seg.name);
  if (isUnbound) {
    for (const pair of pairListOf(val)) {
      yield* walkContainer(pair[1], path, idx + 1, env.bind(seg.name, pair[0]), stepFn);
    }
    return;
  }
  for (const [keyVal, nextEnv] of evaluate(seg, env)) {
    const childVal = stepFn(val, keyVal);
    if (childVal !== undefined) yield* walkContainer(childVal, path, idx + 1, nextEnv, stepFn);
  }
}

function collectTreeBranches(treeNode, base) {
  const byKey = new Map();
  if (base !== undefined) {
    for (const [k, v] of pairListOf(base)) {
      byKey.set(keyOf(k), { key: k, children: [], baseChild: v });
    }
  }
  for (const child of treeNode.children.values()) {
    if (child.rules?.kind === 'function') continue;
    const id = keyOf(child.key);
    if (byKey.has(id)) {
      byKey.get(id).children.push(child);
    } else {
      const baseChild = base !== undefined ? stepBase(base, child.key) : undefined;
      byKey.set(id, { key: child.key, children: [child], baseChild });
    }
  }
  return [...byKey.values()].sort((a, b) => compare(a.key, b.key));
}

function* walkBranch(branch, path, idx, env, prevRef) {
  const { key, children, baseChild } = branch;
  const boundEnv = env.bind(path[idx].name, key);
  if (children.length <= 1) {
    yield* walkDataRef(path, idx + 1, children[0], baseChild, boundEnv, prevRef);
    return;
  }
  let firstVal;
  let hasFirst = false;
  for (const child of children) {
    for (const [v, e] of walkDataRef(path, idx + 1, child, baseChild, boundEnv, prevRef)) {
      if (!hasFirst) {
        firstVal = v;
        hasFirst = true;
        yield [v, e];
      } else if (!equal(firstVal, v)) {
        throw regoError(CODES.evalConflict, 'object keys must be unique');
      }
    }
  }
}

function* walkGroundSeg(seg, env, onKey) {
  for (const [k, e] of evaluate(seg, env)) yield* onKey(k, e);
}

function* walkRuleAt(treeNode, base, path, idx, env, prevRef) {
  const rs = treeNode.rules;
  if (rs.kind === 'function') {
    if (base !== undefined) yield* walkContainer(base, path, idx, env, stepBase);
    return;
  }
  if (rs.kind === 'object' && idx < path.length) {
    const seg = path[idx];
    if (!(seg.kind === 'Var' && !env.isBound(seg.name))) {
      yield* walkGroundSeg(seg, env, function* onObjectKey(k, e) {
        const hit = evalObjectKeyLookup(rs, k, e.ctx, prevRef);
        if (hit !== undefined) {
          yield* walkContainer(hit, path, idx + 1, e, stepValue);
        } else {
          const child = treeNode.children.get(writtenKey(k));
          const baseChild = base !== undefined ? stepBase(base, k) : undefined;
          yield* walkDataRef(path, idx + 1, child, baseChild, e, prevRef);
        }
      });
      return;
    }
  }
  const val = nodeExtentValue(treeNode, env.ctx, prevRef);
  if (val !== undefined) yield* walkContainer(val, path, idx, env, stepValue);
}

export function* walkDataRef(path, idx, treeNode, base, env, prevRef) {
  if (treeNode === undefined) {
    yield* walkContainer(base, path, idx, env, stepBase);
    return;
  }
  if (treeNode.rules !== null) {
    yield* walkRuleAt(treeNode, base, path, idx, env, prevRef);
    return;
  }
  if (idx === path.length) {
    const ext = computeExtent(treeNode, env.ctx, prevRef);
    const doc = base !== undefined ? mergeWithBase(base, treeNode, ext, env.ctx) : ext;
    if (doc !== undefined) yield [doc, env];
    return;
  }
  const seg = path[idx];
  if (seg.kind === 'Var' && !env.isBound(seg.name)) {
    for (const branch of collectTreeBranches(treeNode, base)) {
      yield* walkBranch(branch, path, idx, env, prevRef);
    }
    return;
  }
  yield* walkGroundSeg(seg, env, function* onTreeKey(k, e) {
    const child = treeNode.children.get(writtenKey(k));
    const baseChild = base !== undefined ? stepBase(base, k) : undefined;
    yield* walkDataRef(path, idx + 1, child, baseChild, e, prevRef);
  });
}
