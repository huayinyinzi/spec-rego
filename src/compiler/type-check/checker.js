// Core term, literal, call and ref type checker for L035-type-check.

import { catalogueEntry } from '../../core/catalogue.js';
import { CODES } from '../../core/errors.js';
import { refPathText } from '../../core/text.js';
import { keyOf } from '../../core/value.js';
import { builtinDeclType } from './decl.js';
import { formatRef, writtenKey } from './format.js';
import {
  ANY, ANY_SET, BOOLEAN, STRING,
  arrayOfType, intersectTypes, keysOf, objectOfType, scalarTypeOf, selectType, setOfType, unionTypes, valuesOf,
} from './lattice.js';
import { checkAssign, checkEq, isUnboundVar, matchPatternType } from './unify.js';

function pushError(state, message) {
  state.errors.push({ code: CODES.type, message });
}

function checkCallArgs(args, decl, arity, name, env, state) {
  let bad = false;
  for (let i = 0; i < arity; i += 1) {
    const at = checkTerm(args[i], env, state);
    const narrowed = at ? intersectTypes(decl.args[i], at) : null;
    if (at && !narrowed) bad = true;
    if (narrowed && args[i].kind === 'Var') {
      env.set(args[i].name, narrowed);
      (state.narrowOrigin ??= new Map()).set(args[i].name, name);
    }
  }
  if (bad) {
    pushError(state, `${name}: invalid argument(s)`);
    return null;
  }
  if (args.length === arity + 1) {
    if (!matchPatternType(args[arity], decl.result, env, state)) {
      pushError(state, `${name}: invalid argument(s)`);
      return null;
    }
    return BOOLEAN;
  }
  return decl.result;
}

function checkCall(node, env, state, allowOut) {
  const { target } = node;
  if (target === null) {
    for (const a of node.args) checkTerm(a, env, state);
    return ANY;
  }
  if (target.kind === 'builtin') {
    const { name } = target;
    if (name === 'assign') return checkAssign(node, env, state);
    if (name === 'eq') return checkEq(node, env, state);
    const entry = catalogueEntry(name);
    const decl = builtinDeclType(name);
    if (!entry || !decl) return ANY;
    if (node.args.length < entry.arity || node.args.length > entry.arity + (allowOut ? 1 : 0)) {
      pushError(state, `${name}: arity mismatch`);
      return null;
    }
    return checkCallArgs(node.args, decl, entry.arity, name, env, state);
  }
  const fnType = state.typeOfFunction(target.path);
  const arity = fnType.args.length;
  const fnName = refPathText(target.path);
  if (node.args.length < arity || node.args.length > arity + (allowOut ? 1 : 0)) {
    const msg = state.inQuery
      ? `${fnName}: arity mismatch`
      : `function ${fnName} has arity ${arity}, got ${node.args.length} argument${node.args.length === 1 ? '' : 's'}`;
    pushError(state, msg);
    return null;
  }
  return checkCallArgs(node.args, fnType, arity, fnName, env, state);
}

function stepSegments(t, node, fromIdx, env, state) {
  let cur = t;
  for (let i = fromIdx; i < node.path.length; i += 1) {
    const seg = node.path[i];
    if (cur === null) {
      checkTerm(seg, env, state);
      continue;
    }
    if (seg.kind === 'Scalar') {
      const next = selectType(cur, seg.value);
      if (!next) {
        pushError(state, `undefined ref: ${formatRef(node)}`);
        return null;
      }
      cur = next;
    } else if (isUnboundVar(seg, env)) {
      const kt = keysOf(cur);
      if (!kt) {
        pushError(state, `undefined ref: ${formatRef(node)}`);
        return null;
      }
      env.set(seg.name, kt);
      cur = valuesOf(cur) ?? ANY;
    } else {
      const st = checkTerm(seg, env, state);
      if (!st) return null;
      const kt = keysOf(cur);
      if (!kt || !intersectTypes(kt, st)) {
        pushError(state, `undefined ref: ${formatRef(node)}`);
        return null;
      }
      cur = valuesOf(cur) ?? ANY;
    }
  }
  return cur;
}

function checkDataRef(node, env, state) {
  let treeNode = state.tree;
  for (let i = 0; i < node.path.length; i += 1) {
    const seg = node.path[i];
    if (seg.kind !== 'Scalar') {
      const docType = state.typeOfTreeNode(treeNode);
      return stepSegments(docType, node, i, env, state);
    }
    const child = treeNode.children.get(writtenKey(seg.value));
    if (child === undefined) {
      return stepSegments(ANY, node, i + 1, env, state);
    }
    if (child.rules !== null) {
      if (child.rules.kind === 'function') {
        pushError(state, `function ${formatRef(node)} used as reference, not called`);
        return null;
      }
      const rt = state.typeOfTreeNode(child);
      return stepSegments(rt, node, i + 1, env, state);
    }
    treeNode = child;
  }
  return state.typeOfTreeNode(treeNode);
}

function checkRef(node, env, state) {
  if (node.head.kind === 'Var') {
    const { name } = node.head;
    if (env.has(name)) return stepSegments(env.get(name), node, 0, env, state);
    if (name === 'data') return checkDataRef(node, env, state);
    return stepSegments(ANY, node, 0, env, state);
  }
  const headType = checkTerm(node.head, env, state);
  return headType ? stepSegments(headType, node, 0, env, state) : null;
}

function checkObjectTerm(node, env, state) {
  const staticMap = new Map();
  let dynKey = null;
  let dynVal = null;
  for (const [k, v] of node.entries) {
    const kt = checkTerm(k, env, state);
    const vt = checkTerm(v, env, state);
    if (!kt || !vt) continue;
    if (k.kind === 'Scalar') {
      const id = keyOf(k.value);
      const prev = staticMap.get(id);
      staticMap.set(id, { key: k.value, type: prev ? unionTypes(prev.type, vt) : vt });
    } else {
      dynKey = unionTypes(dynKey, kt);
      dynVal = unionTypes(dynVal, vt);
    }
  }
  return objectOfType(staticMap, dynKey ? { key: dynKey, value: dynVal } : null);
}

function checkSetTerm(node, env, state) {
  if (node.items.length === 0) return ANY_SET;
  let acc = null;
  for (const item of node.items) {
    const t = checkTerm(item, env, state);
    if (t) acc = unionTypes(acc, t);
  }
  return setOfType(acc ?? ANY);
}

function checkCompr(node, env, state) {
  const inner = new Map(env);
  checkBody(node.body, inner, state);
  if (node.kind === 'ObjectCompr') {
    const kt = checkTerm(node.key, inner, state) ?? ANY;
    const vt = checkTerm(node.value, inner, state) ?? ANY;
    return objectOfType(new Map(), { key: kt, value: vt });
  }
  const t = checkTerm(node.term, inner, state) ?? ANY;
  return node.kind === 'ArrayCompr' ? arrayOfType(null, t) : setOfType(t);
}

/** Type-check a term AST node, returning its inferred lattice type or null on error. */
export function checkTerm(node, env, state, allowOut = false) {
  if (!node || typeof node !== 'object') return ANY;
  switch (node.kind) {
    case 'Scalar':
      return scalarTypeOf(node.value);
    case 'Var':
      return env.get(node.name) ?? ANY;
    case 'Ref':
      return checkRef(node, env, state);
    case 'Call':
      return checkCall(node, env, state, allowOut);
    case 'ArrayTerm':
      return arrayOfType(node.items.map((item) => checkTerm(item, env, state) ?? ANY), null);
    case 'SetTerm':
      return checkSetTerm(node, env, state);
    case 'ObjectTerm':
      return checkObjectTerm(node, env, state);
    case 'ArrayCompr':
    case 'SetCompr':
    case 'ObjectCompr':
      return checkCompr(node, env, state);
    case 'Template':
      for (const p of node.parts) if (typeof p !== 'string') checkTerm(p, env, state);
      return STRING;
    default:
      return ANY;
  }
}

function bindDomainVars(lit, domainType, env, state) {
  const vt = valuesOf(domainType) ?? ANY;
  if (lit.key) matchPatternType(lit.key, keysOf(domainType) ?? ANY, env, state);
  matchPatternType(lit.value, vt, env, state);
}

function checkLiteral(lit, env, state) {
  for (const m of lit.with ?? []) checkTerm(m.value, env, state);
  const targetEnv = lit.negated ? new Map(env) : env;
  switch (lit.kind) {
    case 'Expr':
      checkTerm(lit.term, targetEnv, state, true);
      break;
    case 'Some':
      break;
    case 'SomeIn': {
      const dt = checkTerm(lit.domain, targetEnv, state) ?? ANY;
      bindDomainVars(lit, dt, targetEnv, state);
      break;
    }
    case 'Every': {
      const dt = checkTerm(lit.domain, targetEnv, state) ?? ANY;
      const inner = new Map(targetEnv);
      bindDomainVars(lit, dt, inner, state);
      checkBody(lit.body, inner, state);
      break;
    }
    case 'And':
    case 'Or':
      checkBody(lit.left, targetEnv, state);
      checkBody(lit.right, targetEnv, state);
      break;
    default:
      break;
  }
}

function collectBoundVars(body) {
  const bound = new Set();
  for (const lit of body) {
    const term = lit.kind === 'Expr' ? lit.term : null;
    if (term?.kind === 'Call' && (term.target?.name === 'eq' || term.target?.name === 'assign')) {
      for (const arg of term.args) if (arg.kind === 'Var') bound.add(arg.name);
    }
  }
  return bound;
}

/** Type-check every literal in a body left to right. */
export function checkBody(body, env, state) {
  const outer = state.laterBound;
  state.laterBound = collectBoundVars(body);
  for (const lit of body) checkLiteral(lit, env, state);
  state.laterBound = outer;
}
