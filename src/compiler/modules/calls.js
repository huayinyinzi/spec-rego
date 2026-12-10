// Call and ref checks for L004-modules (see checks.js for the compile-check order): undefined functions, call
// arity and argument kinds on face evidence, and refs that statically cannot resolve.

import { catalogueEntry } from '../../core/catalogue.js';
import { CODES } from '../../core/errors.js';
import { specialOf } from '../../core/registry.js';
import { refPathText } from '../../core/text.js';
import { typeName } from '../../core/value.js';
import { collectBodyLocals, collectBoundNames, dottedNameOf } from './resolve.js';
import { patternVars, segKey } from './safety.js';

function nodeAtPath(tree, path) {
  return path.reduce((node, seg) => node?.children.get(segKey(seg)), tree);
}

function dottedPath(path) {
  return refPathText(path);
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

function checkBuiltinCall(node, tree, errors, phase, allowOut) {
  const { target } = node;
  const entry = catalogueEntry(target.name);
  if (entry === undefined || specialOf(target.name) !== undefined) return;
  if (phase === 'targets') {
    if (node.args.length < entry.arity || node.args.length > entry.arity + (allowOut ? 1 : 0)) {
      errors.push({ code: CODES.type, message: `${target.name}: arity mismatch` });
    }
    return;
  }
  if (node.args.length < entry.arity || node.args.length > entry.arity + 1) return;
  for (let i = 0; i < entry.arity && i < node.args.length; i++) {
    const kinds = kindSetOf(entry.decl.args[i]);
    const ev = evidenceKind(node.args[i], tree);
    if (kinds !== null && ev !== null && !kinds.has(ev)) {
      errors.push({ code: CODES.type, message: `${target.name}: invalid argument(s)` });
      return;
    }
  }
}

function checkUserCall(node, tree, errors, phase, inQuery, allowOut) {
  if (phase !== 'targets') return;
  const { target } = node;
  const rs = nodeAtPath(tree, target.path)?.rules;
  if (rs === undefined || rs === null) return;
  const fnArity = rs.rules[0]?.args?.length ?? rs.default?.args?.length ?? 0;
  if (node.args.length < fnArity || node.args.length > fnArity + (allowOut ? 1 : 0)) {
    errors.push({
      code: CODES.type,
      message: inQuery
        ? `${dottedPath(target.path)}: arity mismatch`
        : `function ${dottedPath(target.path)} has arity ${fnArity}, got ${node.args.length} arguments`,
    });
  }
}

function checkOneCall(node, locals, tree, errors, phase, inQuery, allowOut) {
  const { target } = node;
  if (target === null) {
    if (phase !== 'targets') return;
    if (node.fn.kind === 'Ref' && node.fn.head.kind === 'Var' && locals.has(node.fn.head.name)) return;
    const name = dottedNameOf(node.fn);
    if (name !== null) errors.push({ code: CODES.type, message: `undefined function ${name}` });
    return;
  }
  if (target.kind === 'builtin') checkBuiltinCall(node, tree, errors, phase, allowOut);
  else checkUserCall(node, tree, errors, phase, inQuery, allowOut);
}

function checkCallsInTerm(node, locals, tree, errors, phase, inQuery, top = false) {
  if (!node || typeof node !== 'object') return;
  switch (node.kind) {
    case 'Call':
      for (const a of node.args) checkCallsInTerm(a, locals, tree, errors, phase, inQuery);
      checkCallsInTerm(node.fn, locals, tree, errors, phase, inQuery);
      checkOneCall(node, locals, tree, errors, phase, inQuery, top);
      break;
    case 'Ref':
      checkCallsInTerm(node.head, locals, tree, errors, phase, inQuery);
      for (const s of node.path) checkCallsInTerm(s, locals, tree, errors, phase, inQuery);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) checkCallsInTerm(item, locals, tree, errors, phase, inQuery);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        checkCallsInTerm(k, locals, tree, errors, phase, inQuery);
        checkCallsInTerm(v, locals, tree, errors, phase, inQuery);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      checkCallsInTerm(node.term, locals, tree, errors, phase, inQuery);
      checkCallsInBody(node.body, locals, tree, errors, phase, inQuery);
      break;
    case 'ObjectCompr':
      checkCallsInTerm(node.key, locals, tree, errors, phase, inQuery);
      checkCallsInTerm(node.value, locals, tree, errors, phase, inQuery);
      checkCallsInBody(node.body, locals, tree, errors, phase, inQuery);
      break;
    case 'Template':
      for (const part of node.parts) if (typeof part !== 'string') checkCallsInTerm(part, locals, tree, errors, phase, inQuery);
      break;
    default:
      break;
  }
}

function checkCallsInLiteral(lit, locals, tree, errors, phase, inQuery) {
  switch (lit.kind) {
    case 'Expr':
      checkCallsInTerm(lit.term, locals, tree, errors, phase, inQuery, true);
      break;
    case 'SomeIn':
      checkCallsInTerm(lit.domain, locals, tree, errors, phase, inQuery);
      break;
    case 'Every':
      checkCallsInTerm(lit.domain, locals, tree, errors, phase, inQuery);
      checkCallsInBody(lit.body, locals, tree, errors, phase, inQuery);
      break;
    case 'And':
    case 'Or':
      checkCallsInBody(lit.left, locals, tree, errors, phase, inQuery);
      checkCallsInBody(lit.right, locals, tree, errors, phase, inQuery);
      break;
    default:
      break;
  }
  for (const m of lit.with ?? []) checkCallsInTerm(m.value, locals, tree, errors, phase, inQuery);
}

function checkCallsInBody(body, locals, tree, errors, phase, inQuery) {
  for (const lit of body) checkCallsInLiteral(lit, locals, tree, errors, phase, inQuery);
}

export function checkCalls(ordered, tree, query, errors, phase) {
  const visitRule = (rule) => {
    const locals = new Set();
    if (rule.args) for (const a of rule.args) collectBoundNames(a, locals);
    collectBodyLocals(rule.body, locals);
    for (const s of rule.ref.path) checkCallsInTerm(s, locals, tree, errors, phase, false);
    if (rule.key) checkCallsInTerm(rule.key, locals, tree, errors, phase, false);
    if (rule.value) checkCallsInTerm(rule.value, locals, tree, errors, phase, false);
    checkCallsInBody(rule.body, locals, tree, errors, phase, false);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
  const queryLocals = new Set();
  collectBodyLocals(query, queryLocals);
  checkCallsInBody(query, queryLocals, tree, errors, phase, true);
}

// ---- assign declarations ----

function collectTermVars(term, out) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Var') out.push(term.name);
  else if (term.kind === 'Ref') {
    collectTermVars(term.head, out);
    for (const seg of term.path) collectTermVars(seg, out);
  } else if (term.kind === 'Call') {
    for (const a of term.args) collectTermVars(a, out);
  } else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    for (const item of term.items) collectTermVars(item, out);
  } else if (term.kind === 'ObjectTerm') {
    for (const [k, v] of term.entries) {
      collectTermVars(k, out);
      collectTermVars(v, out);
    }
  }
}

function checkDeclarationsInBody(body, errors) {
  const assigned = new Set();
  const declared = new Set();
  for (const lit of body) {
    if (errors.length > 0) return;
    if (lit.kind === 'Some') {
      for (const v of lit.vars) {
        if (assigned.has(v.name)) {
          errors.push({ code: CODES.compile, message: `var ${v.name} assigned above` });
          return;
        }
        if (declared.has(v.name)) {
          errors.push({ code: CODES.compile, message: `var ${v.name} declared above` });
          return;
        }
        declared.add(v.name);
      }
    } else if (lit.kind === 'Expr' && lit.term.kind === 'Call' && lit.term.target?.name === 'assign') {
      const vars = [];
      patternVars(lit.term.args[0], vars);
      const rhsVars = [];
      collectTermVars(lit.term.args[1], rhsVars);
      for (const name of vars) {
        if (rhsVars.includes(name)) {
          errors.push({ code: CODES.compile, message: `var ${name} referenced above` });
          return;
        }
      }
      for (const name of vars) {
        if (declared.has(name)) {
          errors.push({ code: CODES.compile, message: `var ${name} declared above` });
          return;
        }
        if (assigned.has(name)) {
          errors.push({ code: CODES.compile, message: `var ${name} assigned above` });
          return;
        }
        assigned.add(name);
      }
    } else if (lit.kind === 'Every') {
      checkDeclarationsInBody(lit.body, errors);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      checkDeclarationsInBody(lit.left, errors);
      checkDeclarationsInBody(lit.right, errors);
    }
  }
}

export function checkDeclarations(ordered, query, errors) {
  const visitRule = (rule) => {
    checkDeclarationsInBody(rule.body, errors);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
  checkDeclarationsInBody(query, errors);
}

