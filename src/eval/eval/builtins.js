// The simple builtins evaluated inside L005-eval: comparison, membership, count and exact
// decimal arithmetic, each yielding [value, env] pairs like every evaluator.

import { catalogueEntry } from '../../core/catalogue.js';
import { CODES, RegoError } from '../../core/errors.js';
import { evaluate, match } from '../../core/eval.js';
import { decimalOf, num, toBigInt, toFloat } from '../../core/number.js';
import { builtinOf } from '../../core/registry.js';
import { compare, equal, holds, isArray, isNumber, isObject, isSet, isString } from '../../core/value.js';

/** evalArgs(terms, env): every [values, env] of the argument terms, left to right. */
export function* evalArgs(terms, env, index = 0, acc = []) {
  if (index === terms.length) {
    yield [acc, env];
    return;
  }
  for (const [val, e] of evaluate(terms[index], env)) {
    yield* evalArgs(terms, e, index + 1, [...acc, val]);
  }
}


export function* emitResult(res, outputTerm, env) {
  if (res === undefined) return;
  if (outputTerm === null) {
    yield [res, env];
    return;
  }
  for (const e2 of match(outputTerm, res, env)) yield [true, e2];
}


const COMPARE_OPS = {
  equal: (c) => c === 0,
  neq: (c) => c !== 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
};

// A number as {coeff, scale}: value = coeff x 10^-scale, coeff a signed bigint.
function scaledOf(n) {
  const d = decimalOf(n);
  if (d.sign === 0) return { coeff: 0n, scale: 0n };
  const scale = BigInt(d.digits.length) - d.exp;
  return { coeff: BigInt(d.sign) * BigInt(d.digits), scale };
}

function numberOfScaled({ coeff, scale }) {
  if (coeff === 0n) return num('0');
  let c = coeff;
  let s = scale;
  while (s > 0n && c % 10n === 0n) {
    c /= 10n;
    s -= 1n;
  }
  const neg = c < 0n;
  const digits = (neg ? -c : c).toString();
  let text;
  if (s <= 0n) text = digits + '0'.repeat(Number(-s));
  else if (BigInt(digits.length) > s) text = `${digits.slice(0, digits.length - Number(s))}.${digits.slice(digits.length - Number(s))}`;
  else text = `0.${'0'.repeat(Number(s) - digits.length)}${digits}`;
  return num(neg ? `-${text}` : text);
}

function arithValue(name, a, b) {
  if (name === 'minus' && isSet(a) && isSet(b)) return undefined;
  if (!isNumber(a) || !isNumber(b)) return undefined;
  if (name === 'rem') {
    const x = toBigInt(a);
    const y = toBigInt(b);
    if (x === null || y === null || y === 0n) {
      throw new RegoError([{ code: CODES.evalBuiltin, message: 'rem: operand must be int' }]);
    }
    return num(x % y);
  }
  if (name === 'div') {
    if (toFloat(b) === 0) {
      throw new RegoError([{ code: CODES.evalBuiltin, message: 'div: divide by zero' }]);
    }
    const x = scaledOf(a);
    const y = scaledOf(b);
    // Exact when the quotient terminates soon; else the double OPA prints.
    let coeff = x.coeff * 10n ** 30n;
    const denom = y.coeff;
    const scale = 30n + x.scale - y.scale;
    if (coeff % denom === 0n) return numberOfScaled({ coeff: coeff / denom, scale });
    return num(toFloat(a) / toFloat(b));
  }
  const x = scaledOf(a);
  const y = scaledOf(b);
  if (name === 'mul') return numberOfScaled({ coeff: x.coeff * y.coeff, scale: x.scale + y.scale });
  const scale = x.scale > y.scale ? x.scale : y.scale;
  const cx = x.coeff * 10n ** (scale - x.scale);
  const cy = y.coeff * 10n ** (scale - y.scale);
  return numberOfScaled({ coeff: name === 'plus' ? cx + cy : cx - cy, scale });
}

function countValue(v) {
  if (isString(v)) return num(BigInt(v.length));
  if (isArray(v)) return num(BigInt(v.length));
  if (isObject(v) || isSet(v)) return num(BigInt(v.size));
  return undefined;
}

function memberValue(name, vals) {
  if (name === 'internal.member_2') {
    const [x, xs] = vals;
    if (isArray(xs)) return xs.some((el) => equal(el, x));
    if (isSet(xs)) return xs.has(x);
    if (isObject(xs)) return xs.entries().some(([, v]) => equal(v, x));
    return false;
  }
  const [k, v, xs] = vals;
  if (isArray(xs)) return isNumber(k) && xs[Number(k.text)] !== undefined && equal(xs[Number(k.text)], v);
  if (isSet(xs)) return equal(k, v) && xs.has(v);
  if (isObject(xs)) return false;
  return false;
}

function simpleValue(name, vals) {
  if (name === 'count') return countValue(vals[0]);
  if (name === 'internal.member_2' || name === 'internal.member_3') return memberValue(name, vals);
  if (COMPARE_OPS[name] !== undefined) {
    const composite = (v) => isArray(v) || isObject(v) || isSet(v);
    if (name !== 'equal' && name !== 'neq' && (composite(vals[0]) || composite(vals[1]))) return undefined;
    return COMPARE_OPS[name](compare(vals[0], vals[1]));
  }
  return arithValue(name, vals[0], vals[1]);
}

export function* evalSimpleBuiltin(node, name, env) {
  const arity = name === 'count' ? 1 : name === 'internal.member_3' ? 3 : 2;
  const hasOut = node.args.length === arity + 1;
  if (node.args.length !== arity && !hasOut) return;
  const inputTerms = hasOut ? node.args.slice(0, arity) : node.args;
  const outputTerm = hasOut ? node.args[arity] : null;
  for (const [vals, e] of evalArgs(inputTerms, env)) {
    const value = simpleValue(name, vals);
    if (value === undefined) continue;
    yield* emitResult(value, outputTerm, e);
  }
}

function isBuiltinEvalError(err) {
  return err instanceof RegoError && (err.code === CODES.evalType || err.code === CODES.evalBuiltin);
}

// A `builtin`-table implementation called once per tuple of argument values (DESIGN.md "Evaluation"): `fn` returns
// the result, `relation` yields it; with one argument more than the catalogue's arity the last is an output the
// result is matched against. A builtin error is set aside (or thrown when strict), any other error propagates.
export function* evalRegisteredBuiltin(node, name, impl, env) {
  const entry = catalogueEntry(name);
  if (entry === undefined) return;
  const hasOut = node.args.length === entry.arity + 1;
  if (node.args.length !== entry.arity && !hasOut) return;
  const inputTerms = hasOut ? node.args.slice(0, entry.arity) : node.args;
  const outputTerm = hasOut ? node.args[entry.arity] : null;
  for (const [vals, e] of evalArgs(inputTerms, env)) {
    const bctx = { name, ctx: e.ctx };
    try {
      if (impl.fn !== undefined) {
        const res = impl.fn(vals, bctx);
        yield* emitResult(res, outputTerm, e);
      } else {
        for (const res of impl.relation(vals, bctx)) {
          yield* emitResult(res, outputTerm, e);
        }
      }
    } catch (err) {
      if (isBuiltinEvalError(err)) {
        e.ctx.builtinErrors.push(err);
        if (e.ctx.strict) throw err;
      } else {
        throw err;
      }
    }
  }
}

export const SIMPLE_BUILTINS = new Set([
  'equal', 'neq', 'gt', 'gte', 'lt', 'lte', 'plus', 'minus', 'mul', 'div', 'rem', 'count',
  'internal.member_2', 'internal.member_3',
]);

// A simple builtin as a body expression: a leaf's `builtin`-table implementation runs first; a stub falls
// back to the G01 simple builtin. Only envs whose call value holds are yielded.
export function* evalSimpleBuiltinExpr(node, name, env) {
  const impl = builtinOf(name);
  if (impl !== undefined && catalogueEntry(name) !== undefined) {
    try {
      for (const [val, e] of evalRegisteredBuiltin(node.term, name, impl, env)) {
        if (holds(val)) yield e;
      }
      return;
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  for (const [val, e] of evalSimpleBuiltin(node.term, name, env)) {
    if (holds(val)) yield e;
  }
}

