// Ref checks for L004-modules (see checks.js for the compile-check order): refs that statically
// cannot resolve, and unification match errors on face evidence.

import { CODES } from '../../core/errors.js';
import { isNumber, typeName } from '../../core/value.js';
import { segKey } from './safety.js';

// ---- refs that cannot resolve ----

function allScalarDefs(rs) {
  return rs.rules.every((rule) => rule.value === null || rule.value.kind === 'Scalar');
}


function checkMatchError(node, errors) {
  if (node.target?.kind !== 'builtin' || node.target.name !== 'eq' || node.args.length !== 2) return;
  const kindOf = (t) => (t.kind === 'Scalar' ? typeName(t.value)
    : t.kind === 'ArrayTerm' ? 'array'
      : t.kind === 'ObjectTerm' ? 'object'
        : t.kind === 'SetTerm' ? 'set' : null);
  const ka = kindOf(node.args[0]);
  const kb = kindOf(node.args[1]);
  if (ka !== null && kb !== null && ka !== kb) {
    errors.push({ code: CODES.type, message: 'match error' });
  }
}

function checkRefsInTerm(node, tree, errors, isFnRef, inQuery) {
  if (!node || typeof node !== 'object') return;
  switch (node.kind) {
    case 'Call': {
      checkRefsInTerm(node.fn, tree, errors, true, inQuery);
      for (const a of node.args) checkRefsInTerm(a, tree, errors, false, inQuery);
      checkMatchError(node, errors);
      break;
    }
    case 'Ref':
      if (!isFnRef) checkOneRef(node, tree, errors, inQuery);
      checkRefsInTerm(node.head, tree, errors, false, inQuery);
      for (const s of node.path) checkRefsInTerm(s, tree, errors, false, false);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) checkRefsInTerm(item, tree, errors, false, inQuery);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        checkRefsInTerm(k, tree, errors, false, inQuery);
        checkRefsInTerm(v, tree, errors, false, inQuery);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      checkRefsInTerm(node.term, tree, errors, false, inQuery);
      checkRefsInBody(node.body, tree, errors, inQuery);
      break;
    case 'ObjectCompr':
      checkRefsInTerm(node.key, tree, errors, false, inQuery);
      checkRefsInTerm(node.value, tree, errors, false, inQuery);
      checkRefsInBody(node.body, tree, errors, inQuery);
      break;
    case 'Template':
      for (const part of node.parts) if (typeof part !== 'string') checkRefsInTerm(part, tree, errors, false, inQuery);
      break;
    default:
      break;
  }
}

function checkRefsInLiteral(lit, tree, errors, inQuery) {
  switch (lit.kind) {
    case 'Expr':
      checkRefsInTerm(lit.term, tree, errors, false, inQuery);
      break;
    case 'SomeIn':
      if (lit.key) checkRefsInTerm(lit.key, tree, errors, false, inQuery);
      checkRefsInTerm(lit.value, tree, errors, false, inQuery);
      checkRefsInTerm(lit.domain, tree, errors, false, inQuery);
      break;
    case 'Every':
      if (lit.key) checkRefsInTerm(lit.key, tree, errors, false, inQuery);
      checkRefsInTerm(lit.value, tree, errors, false, inQuery);
      checkRefsInTerm(lit.domain, tree, errors, false, inQuery);
      checkRefsInBody(lit.body, tree, errors, inQuery);
      break;
    case 'And':
    case 'Or':
      checkRefsInBody(lit.left, tree, errors, inQuery);
      checkRefsInBody(lit.right, tree, errors, inQuery);
      break;
    default:
      break;
  }
  for (const m of lit.with ?? []) checkRefsInTerm(m.value, tree, errors, false, inQuery);
}

function checkRefsInBody(body, tree, errors, inQuery) {
  for (const lit of body) checkRefsInLiteral(lit, tree, errors, inQuery);
}

function refTextOf(node) {
  let text = 'data';
  for (const seg of node.path) {
    if (seg.kind === 'Scalar' && typeof seg.value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg.value)) {
      text += `.${seg.value}`;
    } else if (seg.kind === 'Scalar') {
      text += `[${isNumber(seg.value) ? seg.value.text : JSON.stringify(seg.value)}]`;
    } else if (seg.kind === 'Var') {
      text += `[${seg.name}]`;
    } else {
      text += `[${seg.text ?? ''}]`;
    }
  }
  return text;
}

function checkOneRef(node, tree, errors, inQuery) {
  if (node.head.kind !== 'Var' || node.head.name !== 'data') return;
  let cur = tree;
  for (let i = 0; i < node.path.length; i++) {
    const seg = node.path[i];
    if (seg.kind !== 'Scalar') {
      // A variable segment iterates a package; past a scalar complete rule it cannot resolve.
      if (cur.rules !== null && cur.rules.kind === 'complete' && allScalarDefs(cur.rules)) {
        errors.push({ code: CODES.type, message: `undefined ref: ${refTextOf(node)}` });
      }
      return;
    }
    if (inQuery && typeof seg.value !== 'string' && cur.rules === null && cur.children.size > 0) {
      errors.push({ code: CODES.type, message: `undefined ref: ${refTextOf(node)}` });
      return;
    }
    const child = cur.children.get(segKey(seg.value));
    if (child === undefined) return;
    if (child.rules !== null) {
      if (child.rules.kind === 'function') {
        errors.push({ code: CODES.type, message: `function ${refTextOf(node)} used as reference, not called` });
      } else if (child.rules.kind === 'complete' && i < node.path.length - 1 && allScalarDefs(child.rules)) {
        errors.push({ code: CODES.type, message: `undefined ref: ${refTextOf(node)}` });
      }
      // A variable segment past a scalar complete rule is checked on the next step.
      if (i < node.path.length - 1 && node.path[i + 1].kind !== 'Scalar') {
        cur = child;
        continue;
      }
      return;
    }
    cur = child;
  }
}

export function checkRefs(ordered, tree, query, errors) {
  const visitRule = (rule) => {
    for (const s of rule.ref.path) checkRefsInTerm(s, tree, errors, false, false);
    if (rule.key) checkRefsInTerm(rule.key, tree, errors, false, false);
    if (rule.value) checkRefsInTerm(rule.value, tree, errors, false, false);
    checkRefsInBody(rule.body, tree, errors, false);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
  checkRefsInBody(query, tree, errors, true);
}

