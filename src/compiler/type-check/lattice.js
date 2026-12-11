// OPA v1.23.0 type lattice operations for L035-type-check: contains, union (Or), intersect (And),
// select, keys and values over null, boolean, number, string, array, set, object, any and function.

import { isInteger, toBigInt } from '../../core/number.js';
import { isNumber, keyOf, typeName } from '../../core/value.js';

export const ANY = Object.freeze({ kind: 'any', of: null });
export const NULL = Object.freeze({ kind: 'null' });
export const BOOLEAN = Object.freeze({ kind: 'boolean' });
export const NUMBER = Object.freeze({ kind: 'number' });
export const STRING = Object.freeze({ kind: 'string' });
export const EMPTY_ARRAY = Object.freeze({ kind: 'array', static: Object.freeze([]), dynamic: null });
export const ANY_ARRAY = Object.freeze({ kind: 'array', static: null, dynamic: ANY });
export const ANY_SET = Object.freeze({ kind: 'set', of: ANY });
export const ANY_OBJECT = Object.freeze({
  kind: 'object',
  static: new Map(),
  dynamic: Object.freeze({ key: ANY, value: ANY }),
});

const NO_EXP = /[eE]/;
const SCALARS = { null: NULL, boolean: BOOLEAN, number: NUMBER, string: STRING };

export function isAny(t) {
  return t !== null && t !== undefined && t.kind === 'any' && t.of === null;
}

export function scalarTypeOf(val) {
  return SCALARS[typeName(val)] ?? ANY;
}

export function arrayOfType(staticItems, dynamicType) {
  return { kind: 'array', static: staticItems, dynamic: dynamicType ?? null };
}

export function setOfType(ofType) {
  return { kind: 'set', of: ofType ?? ANY };
}

export function objectOfType(staticMap, dynamicProp) {
  return { kind: 'object', static: staticMap, dynamic: dynamicProp ?? null };
}

export function funcOfType(args, result) {
  return { kind: 'function', args, result: result ?? ANY };
}

function arrayContains(a, b) {
  if (b.dynamic !== null && (a.dynamic === null || !contains(a.dynamic, b.dynamic))) return false;
  const aStatic = a.static ?? [];
  const bStatic = b.static ?? [];
  if (a.static !== null) {
    if (b.static === null) return aStatic.length === 0;
    if (bStatic.length < aStatic.length) return false;
    for (let i = 0; i < aStatic.length; i += 1) {
      if (!contains(aStatic[i], bStatic[i])) return false;
    }
    for (let i = aStatic.length; i < bStatic.length; i += 1) {
      if (a.dynamic === null || !contains(a.dynamic, bStatic[i])) return false;
    }
    return true;
  }
  for (const item of bStatic) {
    if (!contains(a.dynamic, item)) return false;
  }
  return true;
}

function objectContains(a, b) {
  for (const [id, prop] of a.static) {
    const bp = b.static.get(id);
    if (bp === undefined || !contains(prop.type, bp.type)) return false;
  }
  for (const [id, prop] of b.static) {
    if (a.static.has(id)) continue;
    if (a.dynamic === null) return false;
    if (!contains(a.dynamic.key, scalarTypeOf(prop.key)) || !contains(a.dynamic.value, prop.type)) return false;
  }
  if (b.dynamic !== null) {
    if (a.dynamic === null) return false;
    return contains(a.dynamic.key, b.dynamic.key) && contains(a.dynamic.value, b.dynamic.value);
  }
  return true;
}

/** Whether every value of type `b` is also a value of type `a`. */
export function contains(a, b) {
  if (!a || !b) return false;
  if (isAny(a)) return true;
  if (isAny(b)) return false;
  if (b.kind === 'any') return b.of.every((m) => contains(a, m));
  if (a.kind === 'any') return a.of.some((m) => contains(m, b));
  if (a.kind !== b.kind) return false;
  if (a.kind === 'set') return contains(a.of, b.of);
  if (a.kind === 'array') return arrayContains(a, b);
  if (a.kind === 'object') return objectContains(a, b);
  return true;
}

function flattenUnion(t, out) {
  if (t.kind === 'any' && t.of !== null) {
    for (const m of t.of) flattenUnion(m, out);
  } else {
    out.push(t);
  }
}

/** OPA types.Or(a, b): the union of types `a` and `b`. */
export function unionTypes(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  if (contains(a, b)) return a;
  if (contains(b, a)) return b;
  const raw = [];
  flattenUnion(a, raw);
  flattenUnion(b, raw);
  const kept = [];
  for (const m of raw) {
    if (kept.some((k) => contains(k, m))) continue;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if (contains(m, kept[i])) kept.splice(i, 1);
    }
    kept.push(m);
  }
  return kept.length === 1 ? kept[0] : { kind: 'any', of: kept };
}

function intersectArray(a, b) {
  const aStatic = a.static ?? [];
  const bStatic = b.static ?? [];
  const maxStatic = Math.max(aStatic.length, bStatic.length);
  const outStatic = [];
  for (let i = 0; i < maxStatic; i += 1) {
    const ta = i < aStatic.length ? aStatic[i] : a.dynamic;
    const tb = i < bStatic.length ? bStatic[i] : b.dynamic;
    if (!ta || !tb) return null;
    const ti = intersectTypes(ta, tb);
    if (!ti) return null;
    outStatic.push(ti);
  }
  let outDyn = null;
  if (a.dynamic && b.dynamic) {
    outDyn = intersectTypes(a.dynamic, b.dynamic);
    if (!outDyn && maxStatic === 0) return null;
  }
  if (outStatic.length === 0 && outDyn !== null) return arrayOfType(null, outDyn);
  return arrayOfType(outStatic, outDyn);
}

function lookupObjectProp(obj, id, keyVal) {
  const hit = obj.static.get(id);
  if (hit !== undefined) return hit.type;
  if (obj.dynamic && intersectTypes(obj.dynamic.key, scalarTypeOf(keyVal))) return obj.dynamic.value;
  return null;
}

function intersectObject(a, b) {
  const outStatic = new Map();
  for (const [id, prop] of a.static) {
    const bt = lookupObjectProp(b, id, prop.key);
    const vt = bt ? intersectTypes(prop.type, bt) : null;
    if (!vt) return null;
    outStatic.set(id, { key: prop.key, type: vt });
  }
  for (const [id, prop] of b.static) {
    if (outStatic.has(id)) continue;
    const at = lookupObjectProp(a, id, prop.key);
    const vt = at ? intersectTypes(at, prop.type) : null;
    if (!vt) return null;
    outStatic.set(id, { key: prop.key, type: vt });
  }
  let outDyn = null;
  if (a.dynamic && b.dynamic) {
    const dk = intersectTypes(a.dynamic.key, b.dynamic.key);
    const dv = intersectTypes(a.dynamic.value, b.dynamic.value);
    if (dk && dv) outDyn = { key: dk, value: dv };
    else if (outStatic.size === 0) return null;
  }
  return objectOfType(outStatic, outDyn);
}

/** OPA types.And(a, b): the intersection of types `a` and `b`, or null when disjoint. */
export function intersectTypes(a, b) {
  if (!a || !b) return null;
  if (isAny(a)) return b;
  if (isAny(b)) return a;
  if (a.kind === 'any') {
    let acc = null;
    for (const m of a.of) acc = unionTypes(acc, intersectTypes(m, b));
    return acc;
  }
  if (b.kind === 'any') {
    let acc = null;
    for (const m of b.of) acc = unionTypes(acc, intersectTypes(a, m));
    return acc;
  }
  if (a.kind !== b.kind) return null;
  if (a.kind === 'set') {
    const of = intersectTypes(a.of, b.of);
    return of ? setOfType(of) : null;
  }
  if (a.kind === 'array') return intersectArray(a, b);
  if (a.kind === 'object') return intersectObject(a, b);
  return a;
}

function selectArray(t, keyVal) {
  if (!isNumber(keyVal) || NO_EXP.test(keyVal.text) || !isInteger(keyVal)) return null;
  const idx = toBigInt(keyVal);
  if (idx === null || idx < 0n) return null;
  if (t.static && idx < BigInt(t.static.length)) return t.static[Number(idx)];
  return t.dynamic;
}

/** OPA types.Select(t, k): the type at constant key `keyVal`, or null when statically undefined. */
export function selectType(t, keyVal) {
  if (!t) return null;
  if (isAny(t)) return ANY;
  if (t.kind === 'any') {
    let acc = null;
    for (const m of t.of) acc = unionTypes(acc, selectType(m, keyVal));
    return acc;
  }
  if (t.kind === 'array') return selectArray(t, keyVal);
  if (t.kind === 'object') return lookupObjectProp(t, keyOf(keyVal), keyVal);
  if (t.kind === 'set') return intersectTypes(t.of, scalarTypeOf(keyVal));
  return null;
}

function unionOverMembers(t, fn) {
  let acc = null;
  for (const m of t.of) acc = unionTypes(acc, fn(m));
  return acc;
}

/** OPA types.Keys(t): the type of keys/indices of `t`, or null when not indexable. */
export function keysOf(t) {
  if (!t) return null;
  if (isAny(t)) return ANY;
  if (t.kind === 'any') return unionOverMembers(t, keysOf);
  if (t.kind === 'array') return NUMBER;
  if (t.kind === 'set') return t.of;
  if (t.kind === 'object') {
    let acc = t.dynamic ? t.dynamic.key : null;
    for (const prop of t.static.values()) acc = unionTypes(acc, scalarTypeOf(prop.key));
    return acc;
  }
  return null;
}

/** OPA types.Values(t): the type of element/property values of `t`, or null when empty or scalar. */
export function valuesOf(t) {
  if (!t) return null;
  if (isAny(t)) return ANY;
  if (t.kind === 'any') return unionOverMembers(t, valuesOf);
  if (t.kind === 'array') {
    let acc = t.dynamic;
    for (const item of t.static ?? []) acc = unionTypes(acc, item);
    return acc;
  }
  if (t.kind === 'set') return t.of;
  if (t.kind === 'object') {
    let acc = t.dynamic ? t.dynamic.value : null;
    for (const prop of t.static.values()) acc = unionTypes(acc, prop.type);
    return acc;
  }
  return null;
}
