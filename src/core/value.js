// Rego values (DESIGN.md "Values"): null, booleans, RegoNumber, strings, arrays, RegoObject and RegoSet, all immutable.
// An object's keys and a set's elements may be any value; two are the same key or element when their values are equal
// (keyOf). compare() is OPA's total order of values (ast.Compare): by type first (null, boolean, number, string,
// array, object, set), then within the type. Objects and sets iterate in that order, as OPA's do, so every
// enumeration in this program (a ref's keys, a comprehension's outputs, a set printed or turned into an array)
// follows it.

import { InternalError } from './errors.js';
import { RegoNumber, compareNumbers, numberKey } from './number.js';

const TYPE_ORDER = { null: 0, boolean: 1, number: 2, string: 3, array: 4, object: 5, set: 6 };

const keys = new WeakMap();

/** A Rego set: elements by value, iterated in compare() order. Construct with setOf(). */
export class RegoSet {
  #items;
  #sorted = null;

  constructor(items) {
    this.#items = items;
    Object.freeze(this);
  }

  get size() {
    return this.#items.size;
  }

  has(value) {
    return this.#items.has(keyOf(value));
  }

  /** The elements in compare() order. */
  values() {
    if (this.#sorted === null) this.#sorted = Object.freeze([...this.#items.values()].sort(compare));
    return this.#sorted;
  }

  [Symbol.iterator]() {
    return this.values()[Symbol.iterator]();
  }
}

/** A Rego object: [key, value] entries by key value, iterated in compare() order of keys. Construct with objectOf(). */
export class RegoObject {
  #entries;
  #sorted = null;

  constructor(entries) {
    this.#entries = entries;
    Object.freeze(this);
  }

  get size() {
    return this.#entries.size;
  }

  has(key) {
    return this.#entries.has(keyOf(key));
  }

  /** The value under `key`, or undefined. */
  get(key) {
    return this.#entries.get(keyOf(key))?.[1];
  }

  /** The [key, value] entries in compare() order of keys. */
  entries() {
    if (this.#sorted === null) {
      this.#sorted = Object.freeze([...this.#entries.values()].sort((a, b) => compare(a[0], b[0])));
    }
    return this.#sorted;
  }

  /** The keys in compare() order. */
  keys() {
    return this.entries().map((e) => e[0]);
  }

  [Symbol.iterator]() {
    return this.entries()[Symbol.iterator]();
  }
}

/** The set of `values` (an iterable); equal values are one element. */
export function setOf(values = []) {
  const items = new Map();
  for (const v of values) {
    const k = keyOf(v);
    if (!items.has(k)) items.set(k, v);
  }
  return new RegoSet(items);
}

/** The object of `pairs` ([key, value] each); of two equal keys the first key's spelling and the later value stand. */
export function objectOf(pairs = []) {
  const entries = new Map();
  for (const [k, v] of pairs) {
    const id = keyOf(k);
    entries.set(id, Object.freeze([entries.get(id)?.[0] ?? k, v]));
  }
  return new RegoObject(entries);
}

/** The frozen array of `items`. */
export function arrayOf(items = []) {
  return Object.freeze([...items]);
}

export const EMPTY_OBJECT = objectOf();
export const EMPTY_SET = setOf();

/** OPA's name of the type of `v` (ast.ValueName): null, boolean, number, string, array, object or set. */
export function typeName(v) {
  if (v === null) return 'null';
  if (v === true || v === false) return 'boolean';
  if (typeof v === 'string') return 'string';
  if (v instanceof RegoNumber) return 'number';
  if (Array.isArray(v)) return 'array';
  if (v instanceof RegoObject) return 'object';
  if (v instanceof RegoSet) return 'set';
  throw new InternalError(`not a Rego value: ${String(v)}`);
}

export const isNumber = (v) => v instanceof RegoNumber;
export const isString = (v) => typeof v === 'string';
export const isBoolean = (v) => v === true || v === false;
export const isArray = (v) => Array.isArray(v);
export const isObject = (v) => v instanceof RegoObject;
export const isSet = (v) => v instanceof RegoSet;

/** Whether `v` is a scalar: null, a boolean, a number or a string. */
export function isScalar(v) {
  return v === null || isBoolean(v) || isNumber(v) || isString(v);
}

/** Whether an expression whose value is `v` holds: every defined value but `false`. */
export function holds(v) {
  return v !== false;
}

function scalarKey(v) {
  if (v === null) return 'z';
  if (v === true) return 't';
  if (v === false) return 'f';
  if (typeof v === 'string') return `s${JSON.stringify(v)}`;
  if (v instanceof RegoNumber) return `n${numberKey(v)}`;
  return null;
}

function cachedKey(v) {
  const s = scalarKey(v);
  return s !== null ? s : keys.get(v);
}

function pushKeyChildren(stack, v) {
  if (Array.isArray(v)) {
    for (const x of v) {
      if (cachedKey(x) === undefined) stack.push({ v: x, done: false });
    }
  } else if (v instanceof RegoObject) {
    for (const [k, x] of v.entries()) {
      if (cachedKey(k) === undefined) stack.push({ v: k, done: false });
      if (cachedKey(x) === undefined) stack.push({ v: x, done: false });
    }
  } else if (v instanceof RegoSet) {
    for (const x of v.values()) {
      if (cachedKey(x) === undefined) stack.push({ v: x, done: false });
    }
  } else {
    throw new InternalError(`not a Rego value: ${String(v)}`);
  }
}

function buildCompositeKey(v) {
  if (Array.isArray(v)) return `a[${v.map(cachedKey).join(',')}]`;
  if (v instanceof RegoObject) return `o{${v.entries().map(([k, x]) => `${cachedKey(k)}:${cachedKey(x)}`).join(',')}}`;
  return `S{${v.values().map(cachedKey).join(',')}}`;
}

/** The canonical key of `v`'s value: two values share it exactly when compare() says they are equal. */
export function keyOf(v) {
  const quick = cachedKey(v);
  if (quick !== undefined) return quick;
  const stack = [{ v, done: false }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (keys.has(frame.v)) continue;
    if (frame.done) {
      keys.set(frame.v, buildCompositeKey(frame.v));
    } else {
      stack.push({ v: frame.v, done: true });
      pushKeyChildren(stack, frame.v);
    }
  }
  return keys.get(v);
}

// A UTF-16 code unit mapped so that comparing mapped units orders strings by code point, as Go compares UTF-8 bytes.
function unitRank(c) {
  if (c >= 0xd800 && c <= 0xdfff) return c + 0x2000;
  if (c >= 0xe000) return c - 0x800;
  return c;
}

/** Strings in code point order (Go's string order). */
export function compareStrings(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return unitRank(x) < unitRank(y) ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

function pushSeqCompare(stack, a, b) {
  const len = Math.min(a.length, b.length);
  if (a.length !== b.length) stack.push({ cmp: Math.sign(a.length - b.length) });
  for (let i = len - 1; i >= 0; i -= 1) stack.push([a[i], b[i]]);
}

function pushObjCompare(stack, a, b) {
  const x = a.entries();
  const y = b.entries();
  const len = Math.min(x.length, y.length);
  if (x.length !== y.length) stack.push({ cmp: Math.sign(x.length - y.length) });
  for (let i = len - 1; i >= 0; i -= 1) {
    stack.push([x[i][1], y[i][1]], [x[i][0], y[i][0]]);
  }
}

function compareScalar(type, a, b) {
  if (type === 'null') return 0;
  if (type === 'boolean') return a === b ? 0 : a ? 1 : -1;
  if (type === 'number') return compareNumbers(a, b);
  return compareStrings(a, b);
}

/** OPA's total order of values: -1, 0 or 1. */
export function compare(a, b) {
  if (a === b) return 0;
  const stack = [[a, b]];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!Array.isArray(item)) return item.cmp;
    const [x, y] = item;
    if (x === y) continue;
    const tx = typeName(x);
    const ty = typeName(y);
    if (tx !== ty) return TYPE_ORDER[tx] < TYPE_ORDER[ty] ? -1 : 1;
    if (tx === 'array') pushSeqCompare(stack, x, y);
    else if (tx === 'set') pushSeqCompare(stack, x.values(), y.values());
    else if (tx === 'object') pushObjCompare(stack, x, y);
    else {
      const c = compareScalar(tx, x, y);
      if (c !== 0) return c;
    }
  }
  return 0;
}

/** Whether `a` and `b` are the same value. */
export function equal(a, b) {
  return a === b || keyOf(a) === keyOf(b);
}
