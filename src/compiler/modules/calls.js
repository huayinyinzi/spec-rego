// Call and ref checks for L004-modules (see checks.js for the compile-check order): undefined functions, call
// arity and argument kinds on face evidence, and refs that statically cannot resolve.

import { catalogueEntry } from '../../core/catalogue.js';
import { CODES } from '../../core/errors.js';
import { specialOf } from '../../core/registry.js';
import { isNumber, keyOf, typeName } from '../../core/value.js';
import { collectBodyLocals, collectBoundNames, dottedNameOf } from './resolve.js';

function segKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

function nodeAtPath(tree, path) {
  return path.reduce((node, seg) => node?.children.get(segKey(seg)), tree);
}

function dottedPath(path) {
  let out = 'data';
  for (const seg of path) out += `.${isNumber(seg) ? seg.text : String(seg)}`;
  return out;
}

// ---- calls: undefined functions, arity, argument kinds ----

function kindSetOf(t) {
  if (t === null || t === undefined) return null;
  if (t.kind === 'any') {
    if (!t.of || t.of.length === 0) return null;
    const out = new Set();
    for (const m of t.of) {
      const ks = kindSetOf(m);
      if (ks === null) return null;
      for (const k of ks) out.add(k);
    }
    return out;
  }
  return new Set([t.kind]);
}

function refEvidenceKind(term, tree) {
  const rs = nodeAtPath(tree, term.path.map((s) => s.value))?.rules;
  if (rs?.kind !== 'complete') return null;
  let kind = null;
  for (const rule of rs.rules) {
    if (rule.value !== null && rule.value.kind !== 'Scalar') return null;
    const k = rule.value === null ? 'boolean' : typeName(rule.value.value);
    if (kind === null) kind = k;
    else if (kind !== k) return null;
  }
  return kind;
}

function evidenceKind(term, tree) {
  if (term.kind === 'Scalar') return typeName(term.value);
  if (term.kind === 'Call' && term.target?.kind === 'builtin') {
    const entry = catalogueEntry(term.target.name);
    if (entry === undefined) return null;
    const ks = kindSetOf(entry.decl.result);
    return ks !== null && ks.size === 1 ? [...ks][0] : null;
  }
  if (term.kind === 'Ref' && term.head.kind === 'Var' && term.head.name === 'data'
    && term.path.every((s) => s.kind === 'Scalar')) return refEvidenceKind(term, tree);
  return null;
}

function checkBuiltinCall(node, tree, errors) {
  const { target } = node;
  const entry = catalogueEntry(target.name);
  if (entry === undefined || specialOf(target.name) !== undefined) return;
  if (node.args.length < entry.arity || node.args.length > entry.arity + 1) {
    errors.push({ code: CODES.type, message: `${target.name}: arity mismatch` });
    return;
  }
  for (let i = 0; i < entry.arity && i < node.args.length; i++) {
    const kinds = kindSetOf(entry.decl.args[i]);
    const ev = evidenceKind(node.args[i], tree);
    if (kinds !== null && ev !== null && !kinds.has(ev)) {
      errors.push({ code: CODES.type, message: `${target.name}: invalid argument(s)` });
      return;
    }
  }
}

function checkUserCall(node, tree, errors) {
  const { target } = node;
  const rs = nodeAtPath(tree, target.path)?.rules;
  if (rs === undefined || rs === null) return;
  const fnArity = rs.rules[0]?.args?.length ?? rs.default?.args?.length ?? 0;
  if (node.args.length < fnArity || node.args.length > fnArity + 1) {
    errors.push({ code: CODES.type, message: `${dottedPath(target.path)}: arity mismatch` });
  }
}

function checkOneCall(node, locals, tree, errors) {
  const { target } = node;
  if (target === null) {
    if (node.fn.kind === 'Ref' && node.fn.head.kind === 'Var' && locals.has(node.fn.head.name)) return;
    const name = dottedNameOf(node.fn);
    if (name !== null) errors.push({ code: CODES.type, message: `undefined function ${name}` });
    return;
  }
  if (target.kind === 'builtin') checkBuiltinCall(node, tree, errors);
  else checkUserCall(node, tree, errors);
}

function checkCallsInTerm(node, locals, tree, errors) {
  if (!node || typeof node !== 'object') return;
  switch (node.kind) {
    case 'Call':
      for (const a of node.args) checkCallsInTerm(a, locals, tree, errors);
      checkCallsInTerm(node.fn, locals, tree, errors);
      checkOneCall(node, locals, tree, errors);
      break;
    case 'Ref':
      checkCallsInTerm(node.head, locals, tree, errors);
      for (const s of node.path) checkCallsInTerm(s, locals, tree, errors);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) checkCallsInTerm(item, locals, tree, errors);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        checkCallsInTerm(k, locals, tree, errors);
        checkCallsInTerm(v, locals, tree, errors);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      checkCallsInTerm(node.term, locals, tree, errors);
      checkCallsInBody(node.body, locals, tree, errors);
      break;
    case 'ObjectCompr':
      checkCallsInTerm(node.key, locals, tree, errors);
      checkCallsInTerm(node.value, locals, tree, errors);
      checkCallsInBody(node.body, locals, tree, errors);
      break;
    case 'Template':
      for (const part of node.parts) if (typeof part !== 'string') checkCallsInTerm(part, locals, tree, errors);
      break;
    default:
      break;
  }
}

function checkCallsInLiteral(lit, locals, tree, errors) {
  switch (lit.kind) {
    case 'Expr':
      checkCallsInTerm(lit.term, locals, tree, errors);
      break;
    case 'SomeIn':
      checkCallsInTerm(lit.domain, locals, tree, errors);
      break;
    case 'Every':
      checkCallsInTerm(lit.domain, locals, tree, errors);
      checkCallsInBody(lit.body, locals, tree, errors);
      break;
    case 'And':
    case 'Or':
      checkCallsInBody(lit.left, locals, tree, errors);
      checkCallsInBody(lit.right, locals, tree, errors);
      break;
    default:
      break;
  }
  for (const m of lit.with ?? []) checkCallsInTerm(m.value, locals, tree, errors);
}

function checkCallsInBody(body, locals, tree, errors) {
  for (const lit of body) checkCallsInLiteral(lit, locals, tree, errors);
}

export function checkCalls(ordered, tree, query, errors) {
  const visitRule = (rule) => {
    const locals = new Set();
    if (rule.args) for (const a of rule.args) collectBoundNames(a, locals);
    collectBodyLocals(rule.body, locals);
    for (const s of rule.ref.path) checkCallsInTerm(s, locals, tree, errors);
    if (rule.key) checkCallsInTerm(rule.key, locals, tree, errors);
    if (rule.value) checkCallsInTerm(rule.value, locals, tree, errors);
    checkCallsInBody(rule.body, locals, tree, errors);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
  const queryLocals = new Set();
  collectBodyLocals(query, queryLocals);
  checkCallsInBody(query, queryLocals, tree, errors);
}

// ---- refs that cannot resolve ----

function allScalarDefs(rs) {
  return rs.rules.every((rule) => rule.value === null || rule.value.kind === 'Scalar');
}

function checkRefsInTerm(node, tree, errors, isFnRef) {
  if (!node || typeof node !== 'object') return;
  switch (node.kind) {
    case 'Call':
      checkRefsInTerm(node.fn, tree, errors, true);
      for (const a of node.args) checkRefsInTerm(a, tree, errors, false);
      break;
    case 'Ref':
      if (!isFnRef) checkOneRef(node, tree, errors);
      checkRefsInTerm(node.head, tree, errors, false);
      for (const s of node.path) checkRefsInTerm(s, tree, errors, false);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) checkRefsInTerm(item, tree, errors, false);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        checkRefsInTerm(k, tree, errors, false);
        checkRefsInTerm(v, tree, errors, false);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      checkRefsInTerm(node.term, tree, errors, false);
      checkRefsInBody(node.body, tree, errors);
      break;
    case 'ObjectCompr':
      checkRefsInTerm(node.key, tree, errors, false);
      checkRefsInTerm(node.value, tree, errors, false);
      checkRefsInBody(node.body, tree, errors);
      break;
    case 'Template':
      for (const part of node.parts) if (typeof part !== 'string') checkRefsInTerm(part, tree, errors, false);
      break;
    default:
      break;
  }
}

function checkRefsInLiteral(lit, tree, errors) {
  switch (lit.kind) {
    case 'Expr':
      checkRefsInTerm(lit.term, tree, errors, false);
      break;
    case 'SomeIn':
      if (lit.key) checkRefsInTerm(lit.key, tree, errors, false);
      checkRefsInTerm(lit.value, tree, errors, false);
      checkRefsInTerm(lit.domain, tree, errors, false);
      break;
    case 'Every':
      if (lit.key) checkRefsInTerm(lit.key, tree, errors, false);
      checkRefsInTerm(lit.value, tree, errors, false);
      checkRefsInTerm(lit.domain, tree, errors, false);
      checkRefsInBody(lit.body, tree, errors);
      break;
    case 'And':
    case 'Or':
      checkRefsInBody(lit.left, tree, errors);
      checkRefsInBody(lit.right, tree, errors);
      break;
    default:
      break;
  }
  for (const m of lit.with ?? []) checkRefsInTerm(m.value, tree, errors, false);
}

function checkRefsInBody(body, tree, errors) {
  for (const lit of body) checkRefsInLiteral(lit, tree, errors);
}

function checkOneRef(node, tree, errors) {
  if (node.head.kind !== 'Var' || node.head.name !== 'data') return;
  if (!node.path.every((s) => s.kind === 'Scalar')) return;
  const path = node.path.map((s) => s.value);
  let cur = tree;
  for (let i = 0; i < path.length; i++) {
    const child = cur.children.get(segKey(path[i]));
    if (child === undefined) return;
    if (child.rules !== null) {
      if (child.rules.kind === 'function') {
        errors.push({ code: CODES.type, message: `function ${dottedPath(path)} used as reference, not called` });
      } else if (child.rules.kind === 'complete' && i < path.length - 1 && allScalarDefs(child.rules)) {
        errors.push({ code: CODES.type, message: `undefined ref: ${dottedPath(path)}` });
      }
      return;
    }
    cur = child;
  }
}

export function checkRefs(ordered, tree, query, errors) {
  const visitRule = (rule) => {
    for (const s of rule.ref.path) checkRefsInTerm(s, tree, errors, false);
    if (rule.key) checkRefsInTerm(rule.key, tree, errors, false);
    if (rule.value) checkRefsInTerm(rule.value, tree, errors, false);
    checkRefsInBody(rule.body, tree, errors);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
  checkRefsInBody(query, tree, errors);
}

