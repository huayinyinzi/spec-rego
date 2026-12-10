// Compile-check families for L004-modules (see checks.js for the order): conflicting rule kinds and
// defaults, assign/some declarations, and unsafe variables.

import { catalogueEntry } from '../../core/catalogue.js';
import { CODES } from '../../core/errors.js';
import { refPathText } from '../../core/text.js';
import { isNumber, keyOf } from '../../core/value.js';

export function segKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

export function nodeAt(tree, path) {
  let node = tree;
  for (const seg of path) {
    if (node === undefined) return undefined;
    node = node.children.get(segKey(seg));
  }
  return node;
}

export function dotted(path) {
  return refPathText(path);
}

export function groundPrefix(ref) {
  const out = [];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar') break;
    out.push(seg.value);
  }
  return out;
}

export function ruleSetsInOrder(ordered, tree) {
  const sets = [];
  const seen = new Set();
  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      const headPath = [rule.ref.head.name, ...groundPrefix(rule.ref)];
      const node = nodeAt(tree, [...pkgPath, ...headPath]);
      if (node?.rules && !seen.has(node)) {
        seen.add(node);
        sets.push({ node, path: node.path, edges: [] });
      }
    }
  }
  return sets;
}

export function patternVars(term, out) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Var') out.push(term.name);
  else if (term.kind === 'Ref' && term.head.kind === 'Var' && term.path.length === 0) out.push(term.head.name);
  else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    for (const item of term.items) patternVars(item, out);
  } else if (term.kind === 'ObjectTerm') {
    for (const [, v] of term.entries) patternVars(v, out);
  }
}

// ---- unsafe variables ----

const ROOT_NAMES = new Set(['data', 'input']);

function termSafety(term, produced, required, tree) {
  if (!term || typeof term !== 'object') return;
  switch (term.kind) {
    case 'Var':
      if (!ROOT_NAMES.has(term.name) && !produced.has(term.name)) required.push(term.name);
      break;
    case 'Ref':
      refSafety(term, produced, required, tree);
      break;
    case 'Call':
      callSafety(term, produced, required, tree);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of term.items) termSafety(item, produced, required, tree);
      break;
    case 'ObjectTerm':
      for (const [k, v] of term.entries) {
        termSafety(k, produced, required, tree);
        termSafety(v, produced, required, tree);
      }
      break;
    case 'Template':
      for (const part of term.parts) if (typeof part !== 'string') termSafety(part, produced, required, tree);
      break;
    default:
      break;
  }
}

function refSafety(term, produced, required, tree) {
  let headSafe;
  if (term.head.kind === 'Var') {
    headSafe = ROOT_NAMES.has(term.head.name) || produced.has(term.head.name);
    if (!headSafe) required.push(term.head.name);
  } else {
    termSafety(term.head, produced, required, tree);
    headSafe = true;
  }
  for (const seg of term.path) {
    if (seg.kind === 'Var') {
      if (headSafe) produced.add(seg.name);
      else required.push(seg.name);
    } else termSafety(seg, produced, required, tree);
  }
}

function eqSafety(term, produced, required, tree) {
  const [a, b] = term.args;
  const reqA = [];
  const prodA = new Set(produced);
  termSafety(a, prodA, reqA, tree);
  const reqB = [];
  const prodB = new Set(produced);
  termSafety(b, prodB, reqB, tree);
  for (const v of prodA) produced.add(v);
  for (const v of prodB) produced.add(v);
  const patA = [];
  patternVars(a, patA);
  const patB = [];
  patternVars(b, patB);
  const groundable = (req, pat) => req.every((v) => produced.has(v) || pat.includes(v));
  if (groundable(reqB, patA)) for (const v of patA) produced.add(v);
  if (groundable(reqA, patB)) for (const v of patB) produced.add(v);
  for (const v of [...reqA, ...reqB]) required.push(v);
}

function callSafety(term, produced, required, tree) {
  const name = term.target?.kind === 'builtin' ? term.target.name : null;
  if (name === 'assign') {
    termSafety(term.args[1], produced, required, tree);
    const vars = [];
    patternVars(term.args[0], vars);
    for (const v of vars) produced.add(v);
    return;
  }
  if (name === 'eq') {
    eqSafety(term, produced, required, tree);
    return;
  }
  for (const arg of term.args) termSafety(arg, produced, required, tree);
  const arity = callArity(term, name, tree);
  if (arity !== undefined && term.args.length === arity + 1) {
    const vars = [];
    patternVars(term.args[arity], vars);
    for (const v of vars) produced.add(v);
  }
}

function callArity(term, name, tree) {
  const entry = name !== null ? catalogueEntry(name) : undefined;
  if (entry !== undefined) return entry.arity;
  if (term.target?.kind === 'function') {
    const rs = nodeAt(tree, term.target.path)?.rules;
    return rs?.rules[0]?.args?.length ?? rs?.default?.args?.length;
  }
  return undefined;
}

function everySafety(lit, produced, required, tree) {
  termSafety(lit.domain, produced, required, tree);
  const inner = new Set(produced);
  const vars = [];
  if (lit.key) patternVars(lit.key, vars);
  patternVars(lit.value, vars);
  for (const v of vars) inner.add(v);
  const sub = bodySafety(lit.body, inner, tree);
  for (const v of sub.required) if (!inner.has(v)) required.push(v);
}

// Inside `not`, nothing binds: every variable must already be produced outside.
function negatedSafety(term, produced, required, tree) {
  const innerProduced = new Set(produced);
  const innerRequired = [];
  termSafety(term, innerProduced, innerRequired, tree);
  for (const v of innerRequired) required.push(v);
  for (const v of innerProduced) if (!produced.has(v)) required.push(v);
}

function bodySafety(body, initial, tree) {
  const produced = new Set(initial);
  const required = [];
  const negatedRequired = [];
  for (const lit of body) {
    for (const m of lit.with ?? []) termSafety(m.value, produced, required, tree);
    if (lit.negated) {
      const innerRequired = [];
      if (lit.kind === 'Expr') negatedSafety(lit.term, produced, innerRequired, tree);
      for (const v of innerRequired) {
        required.push(v);
        if (!produced.has(v)) negatedRequired.push(v);
      }
      continue;
    }
    switch (lit.kind) {
      case 'Expr':
        termSafety(lit.term, produced, required, tree);
        break;
      case 'SomeIn': {
        termSafety(lit.domain, produced, required, tree);
        const vars = [];
        if (lit.key) patternVars(lit.key, vars);
        patternVars(lit.value, vars);
        for (const v of vars) produced.add(v);
        break;
      }
      case 'Every':
        everySafety(lit, produced, required, tree);
        break;
      case 'And':
      case 'Or': {
        for (const side of [lit.left, lit.right]) {
          const sub = bodySafety(side, produced, tree);
          for (const v of sub.required) required.push(v);
          for (const v of sub.produced) produced.add(v);
        }
        break;
      }
      default:
        break;
    }
  }
  return { produced, required, negatedRequired };
}

function unsafeIn(required, produced, errors) {
  const seen = new Set();
  for (const name of required) {
    if (seen.has(name) || produced.has(name)) continue;
    seen.add(name);
    if (name.startsWith('$') || name === '_') continue;
    errors.push({ code: CODES.unsafeVar, message: `var ${name} is unsafe` });
    return true;
  }
  return false;
}

function negatedUnsafe(negatedRequired, errors) {
  for (const name of negatedRequired) {
    if (name.startsWith('$') || name === '_') continue;
    errors.push({ code: CODES.unsafeVar, message: `var ${name} is unsafe` });
    return true;
  }
  return false;
}

export function checkUnsafe(ordered, tree, query, errors) {
  const visitRule = (rule) => {
    const initial = [];
    if (rule.args) for (const a of rule.args) patternVars(a, initial);
    const { produced, required, negatedRequired } = bodySafety(rule.body, initial, tree);
    if (negatedUnsafe(negatedRequired, errors)) return true;
    const headRequired = [];
    for (const seg of rule.ref.path) {
      if (seg.kind === 'Var') headRequired.push(seg.name);
      else termSafety(seg, new Set(produced), headRequired, tree);
    }
    if (rule.key) termSafety(rule.key, new Set(produced), headRequired, tree);
    if (rule.value) termSafety(rule.value, new Set(produced), headRequired, tree);
    if (unsafeIn([...required, ...headRequired], produced, errors)) return true;
    if (rule.else) return visitRule(rule.else);
    return false;
  };
  for (const mod of ordered) {
    for (const rule of mod.rules) if (visitRule(rule)) return;
  }
  const { produced, required, negatedRequired } = bodySafety(query, [], tree);
  if (negatedUnsafe(negatedRequired, errors)) return;
  unsafeIn(required, produced, errors);
}
