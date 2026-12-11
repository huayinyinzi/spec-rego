// `functions` stage for L035-type-check: report every call of an undefined function (DESIGN.md "Compile stages").

import { CODES } from '../../core/errors.js';
import { collectWithTargets, formatRef } from './format.js';

function checkCallNode(node, withTargets, errors) {
  for (const a of node.args) checkTerm(a, withTargets, errors);
  if (node.fn.kind === 'Ref') {
    if (node.fn.head.kind !== 'Var') checkTerm(node.fn.head, withTargets, errors);
    for (const s of node.fn.path) checkTerm(s, withTargets, errors);
  }
  if (node.target === null) {
    const name = formatRef(node.fn);
    if (!withTargets || !withTargets.has(name)) {
      errors.push({ code: CODES.type, message: `undefined function ${name}` });
    }
  }
}

function checkTerm(node, withTargets, errors) {
  if (!node || typeof node !== 'object') return;
  switch (node.kind) {
    case 'Call':
      checkCallNode(node, withTargets, errors);
      break;
    case 'Ref':
      checkTerm(node.head, withTargets, errors);
      for (const s of node.path) checkTerm(s, withTargets, errors);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) checkTerm(item, withTargets, errors);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        checkTerm(k, withTargets, errors);
        checkTerm(v, withTargets, errors);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      checkTerm(node.term, withTargets, errors);
      checkBody(node.body, withTargets, errors);
      break;
    case 'ObjectCompr':
      checkTerm(node.key, withTargets, errors);
      checkTerm(node.value, withTargets, errors);
      checkBody(node.body, withTargets, errors);
      break;
    case 'Template':
      for (const p of node.parts) if (typeof p !== 'string') checkTerm(p, withTargets, errors);
      break;
    default:
      break;
  }
}

function checkLiteral(lit, outerWith, errors) {
  const withTargets = collectWithTargets(lit, outerWith);
  for (const m of lit.with ?? []) checkTerm(m.value, outerWith, errors);
  switch (lit.kind) {
    case 'Expr':
      checkTerm(lit.term, withTargets, errors);
      break;
    case 'SomeIn':
      checkTerm(lit.domain, withTargets, errors);
      break;
    case 'Every':
      checkTerm(lit.domain, withTargets, errors);
      checkBody(lit.body, withTargets, errors);
      break;
    case 'And':
    case 'Or':
      checkBody(lit.left, withTargets, errors);
      checkBody(lit.right, withTargets, errors);
      break;
    default:
      break;
  }
}

function checkBody(body, withTargets, errors) {
  for (const lit of body) checkLiteral(lit, withTargets, errors);
}

function checkRule(rule, errors) {
  for (const s of rule.ref.path) checkTerm(s, null, errors);
  if (rule.key) checkTerm(rule.key, null, errors);
  if (rule.value) checkTerm(rule.value, null, errors);
  checkBody(rule.body, null, errors);
  if (rule.else) checkRule(rule.else, errors);
}

/** Collect all undefined-function rego_type_errors across ordered modules and query. */
export function runCheckFunctions(ordered, query) {
  const errors = [];
  for (const mod of ordered) {
    for (const rule of mod.rules) checkRule(rule, errors);
  }
  checkBody(query, null, errors);
  return errors;
}
