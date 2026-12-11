// Pattern matching and unification (`=` and `:=`) type checking for L035-type-check.

import { CODES } from '../../core/errors.js';
import { num } from '../../core/number.js';
import { keyOf } from '../../core/value.js';
import {
  ANY, BOOLEAN,
  arrayOfType, intersectTypes, keysOf, objectOfType, selectType, valuesOf,
} from './lattice.js';

function pushError(state, message) {
  state.errors.push({ code: CODES.type, message });
}

export function isUnboundVar(term, env) {
  return term.kind === 'Var' && !env.has(term.name);
}

function hasUnsafePatternVar(term, env, state) {
  if (!term || typeof term !== 'object') return false;
  if (term.kind === 'Var') return !env.has(term.name) && !state.laterBound?.has(term.name);
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    return term.items.some((item) => hasUnsafePatternVar(item, env, state));
  }
  if (term.kind === 'ObjectTerm') {
    return term.entries.some(([k, v]) => hasUnsafePatternVar(k, env, state) || hasUnsafePatternVar(v, env, state));
  }
  return false;
}

// A composite pattern whose vars safety cannot bind is OPA's unsafe-var error (L031, runs before
// types), not a match error; until L031 lands keep the baseline shape by suppressing here.
const LITERAL_KINDS = new Set(['Scalar', 'ArrayTerm', 'ObjectTerm', 'SetTerm']);

function matchError(state, env, ...terms) {
  const unsafe = terms.some((term) => hasUnsafePatternVar(term, env, state));
  const literalSide = terms.every((term) => LITERAL_KINDS.has(term.kind));
  if (!(unsafe && literalSide)) pushError(state, 'match error');
}

function objectPatternShape(term) {
  const staticMap = new Map();
  let hasDynamic = false;
  for (const [k] of term.entries) {
    if (k.kind === 'Scalar') staticMap.set(keyOf(k.value), { key: k.value, type: ANY });
    else hasDynamic = true;
  }
  return objectOfType(staticMap, hasDynamic ? { key: ANY, value: ANY } : null);
}

function matchObjectPattern(term, expected, env, state) {
  const objType = intersectTypes(objectPatternShape(term), expected);
  if (!objType) return false;
  for (const [k, v] of term.entries) {
    if (k.kind === 'Scalar') {
      const vt = selectType(objType, k.value);
      if (!vt || !matchPatternType(v, vt, env, state)) return false;
    } else {
      const ok = keysOf(objType);
      if (!ok || !matchPatternType(k, ok, env, state)) return false;
      if (!matchPatternType(v, valuesOf(objType) ?? ANY, env, state)) return false;
    }
  }
  return true;
}

/** Bind/check pattern `term` against known type `expected`. Returns false on type mismatch. */
export function matchPatternType(term, expected, env, state) {
  if (!expected) return true;
  if (term.kind === 'Var') {
    const cur = env.get(term.name);
    if (cur === undefined) {
      env.set(term.name, expected);
      return true;
    }
    const inter = intersectTypes(cur, expected);
    if (!inter) return false;
    env.set(term.name, inter);
    return true;
  }
  if (term.kind === 'ArrayTerm') {
    const shape = arrayOfType(term.items.map(() => ANY), null);
    const arrType = intersectTypes(shape, expected);
    if (!arrType) return false;
    for (let i = 0; i < term.items.length; i += 1) {
      const elemExpected = selectType(arrType, num(BigInt(i))) ?? ANY;
      if (!matchPatternType(term.items[i], elemExpected, env, state)) return false;
    }
    return true;
  }
  if (term.kind === 'ObjectTerm') return matchObjectPattern(term, expected, env, state);
  const actual = state.checkTerm(term, env, state);
  return actual === null || intersectTypes(actual, expected) !== null;
}

function unifyArrayTerms(a, b, env, state) {
  if (a.items.length !== b.items.length) {
    matchError(state, env, a, b);
    return;
  }
  const deferred = [];
  for (let i = 0; i < a.items.length; i += 1) {
    if (isUnboundVar(a.items[i], env) && isUnboundVar(b.items[i], env)) {
      deferred.push([a.items[i], b.items[i]]);
    } else {
      unifyTerms(a.items[i], b.items[i], env, state);
    }
  }
  for (const [x, y] of deferred) unifyTerms(x, y, env, state);
}

function unifyObjectTerms(a, b, env, state) {
  const aStatic = new Map();
  const bStatic = new Map();
  let aDyn = false;
  let bDyn = false;
  for (const [k, v] of a.entries) {
    if (k.kind === 'Scalar') aStatic.set(keyOf(k.value), v);
    else aDyn = true;
  }
  for (const [k, v] of b.entries) {
    if (k.kind === 'Scalar') bStatic.set(keyOf(k.value), v);
    else bDyn = true;
  }
  if (aDyn || bDyn) {
    const rt = state.checkTerm(b, env, state);
    if (rt && !matchPatternType(a, rt, env, state)) matchError(state, env, a, b);
    return;
  }
  if (aStatic.size !== bStatic.size) {
    matchError(state, env, a, b);
    return;
  }
  for (const [key, av] of aStatic) {
    if (!bStatic.has(key)) {
      matchError(state, env, a, b);
      return;
    }
    unifyTerms(av, bStatic.get(key), env, state);
  }
}

function isPatternTerm(t) {
  return t.kind === 'ArrayTerm' || t.kind === 'ObjectTerm';
}

function unifyUnbound(a, b, env, state) {
  if (isUnboundVar(a, env) && isUnboundVar(b, env)) {
    env.set(a.name, ANY);
    env.set(b.name, ANY);
    return true;
  }
  if (isUnboundVar(a, env)) {
    const rt = state.checkTerm(b, env, state);
    if (rt) env.set(a.name, rt);
    return true;
  }
  if (isUnboundVar(b, env)) {
    const lt = state.checkTerm(a, env, state);
    if (lt) env.set(b.name, lt);
    return true;
  }
  return false;
}

function unifyComposite(a, b, env, state) {
  if (a.kind === 'ArrayTerm' && b.kind === 'ArrayTerm') {
    unifyArrayTerms(a, b, env, state);
    return true;
  }
  if (a.kind === 'ObjectTerm' && b.kind === 'ObjectTerm') {
    unifyObjectTerms(a, b, env, state);
    return true;
  }
  if (isPatternTerm(a) && !isPatternTerm(b)) {
    const rt = state.checkTerm(b, env, state);
    if (rt && !matchPatternType(a, rt, env, state)) matchError(state, env, a, b);
    return true;
  }
  if (isPatternTerm(b) && !isPatternTerm(a)) {
    const lt = state.checkTerm(a, env, state);
    if (lt && !matchPatternType(b, lt, env, state)) matchError(state, env, a, b);
    return true;
  }
  return false;
}

function unifyTerms(a, b, env, state) {
  if (unifyUnbound(a, b, env, state) || unifyComposite(a, b, env, state)) return;
  const lt = state.checkTerm(a, env, state);
  const rt = state.checkTerm(b, env, state);
  if (!lt || !rt) return;
  const inter = intersectTypes(lt, rt);
  if (!inter) {
    const origin = [a, b].find((term) => term.kind === 'Var' && state.narrowOrigin?.has(term.name));
    if (origin) pushError(state, `${state.narrowOrigin.get(origin.name)}: invalid argument(s)`);
    else matchError(state, env, a, b);
    return;
  }
  if (a.kind === 'Var') env.set(a.name, inter);
  if (b.kind === 'Var') env.set(b.name, inter);
}

/** Type-check `assign(lhs, rhs)` (`:=`). */
export function checkAssign(node, env, state) {
  if (node.args.length !== 2) {
    pushError(state, 'assign: arity mismatch');
    return null;
  }
  const rt = state.checkTerm(node.args[1], env, state);
  if (rt && !matchPatternType(node.args[0], rt, env, state)) {
    matchError(state, env, node.args[0], node.args[1]);
    return null;
  }
  return BOOLEAN;
}

/** Type-check `eq(lhs, rhs)` (`=`). */
export function checkEq(node, env, state) {
  if (node.args.length !== 2) {
    pushError(state, 'eq: arity mismatch');
    return null;
  }
  unifyTerms(node.args[0], node.args[1], env, state);
  return BOOLEAN;
}
