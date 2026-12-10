// Query evaluation helper for L001-api: OPA's capture rewrite, expression values and row bindings.

import { catalogueEntry } from '../core/catalogue.js';
import { evalLiteral, evaluate } from '../core/eval.js';
import { specialOf } from '../core/registry.js';
import { holds } from '../core/value.js';

function collectQueryVars(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectQueryVars(item, out);
    return;
  }
  if (node.kind === 'Var') {
    if (!node.name.startsWith('_$')) out.add(node.name);
    return;
  }
  if (node.kind === 'Ref') {
    if (node.head.kind !== 'Var' || (node.head.name !== 'data' && node.head.name !== 'input')) {
      collectQueryVars(node.head, out);
    }
    collectQueryVars(node.path, out);
    return;
  }
  if (node.kind === 'Call') {
    collectQueryVars(node.args, out);
    return;
  }
  for (const key of ['term', 'items', 'entries', 'key', 'value', 'body', 'vars', 'domain', 'left', 'right', 'parts']) {
    if (node[key] !== undefined) collectQueryVars(node[key], out);
  }
}

function hasIteratingVar(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasIteratingVar);
  if (node.kind === 'Var') return true;
  if (node.kind === 'Ref') {
    const headIsRoot = node.head.kind === 'Var' && (node.head.name === 'data' || node.head.name === 'input');
    return (!headIsRoot && hasIteratingVar(node.head)) || hasIteratingVar(node.path);
  }
  if (node.kind === 'Call') return hasIteratingVar(node.args);
  for (const key of ['items', 'entries', 'key', 'value', 'parts']) {
    if (node[key] !== undefined && hasIteratingVar(node[key])) return true;
  }
  return false;
}

function isSpecialOrOutputCall(term) {
  if (term.kind !== 'Call' || term.target === null) return false;
  if (term.target.kind === 'builtin') {
    if (specialOf(term.target.name) !== undefined) return true;
    const entry = catalogueEntry(term.target.name);
    return entry !== undefined && term.args.length === entry.arity + 1;
  }
  return false;
}

function isSpecialCall(term) {
  return term.kind === 'Call' && term.target?.kind === 'builtin' && specialOf(term.target.name) !== undefined;
}

function canCaptureFalse(query) {
  if (query.length !== 1) return false;
  const lit = query[0];
  if (lit.kind !== 'Expr' || lit.negated) return false;
  if (isSpecialOrOutputCall(lit.term)) return false;
  return !hasIteratingVar(lit.term);
}

// The [value, env] pairs of an Expr literal's term, its `with` replacements applied.
function* evalExprTerm(lit, env) {
  if (lit.with.length === 0) {
    yield* evaluate(lit.term, env);
    return;
  }
  const capture = {
    kind: 'Call',
    text: lit.text,
    fn: { kind: 'Ref', text: 'assign', head: { kind: 'Var', name: 'assign', text: 'assign' }, path: [] },
    args: [{ kind: 'Var', name: '$capture', text: '$capture' }, lit.term],
    target: { kind: 'builtin', name: 'assign' },
    infix: ':=',
  };
  for (const e of evalLiteral({ ...lit, term: capture }, env)) {
    yield [e.lookup('$capture'), e];
  }
}

function* evalQuerySteps(query, idx, env, acc) {
  if (idx === query.length) {
    yield { env, expressions: acc };
    return;
  }
  const lit = query[idx];
  if (lit.kind === 'Expr' && !lit.negated && !isSpecialCall(lit.term)) {
    for (const [val, e] of evalExprTerm(lit, env)) {
      if (holds(val)) yield* evalQuerySteps(query, idx + 1, e, [...acc, { text: lit.text, value: val }]);
    }
    return;
  }
  for (const e of evalLiteral(lit, env)) {
    yield* evalQuerySteps(query, idx + 1, e, [...acc, { text: lit.text, value: true }]);
  }
}

function buildBindings(env, queryVars) {
  const bindings = Object.create(null);
  let count = 0;
  for (const name of env.names()) {
    if (queryVars.has(name)) {
      bindings[name] = env.lookup(name);
      count += 1;
    }
  }
  return count > 0 ? bindings : undefined;
}

export function runQuery(query, env) {
  const queryVars = new Set();
  collectQueryVars(query, queryVars);
  const rows = [];
  if (canCaptureFalse(query)) {
    const lit = query[0];
    for (const [val, e] of evalExprTerm(lit, env)) {
      rows.push({ expressions: [{ text: lit.text, value: val }], bindings: buildBindings(e, queryVars) });
    }
  } else {
    for (const { env: e, expressions } of evalQuerySteps(query, 0, env, [])) {
      rows.push({ expressions, bindings: buildBindings(e, queryVars) });
    }
  }
  if (env.ctx.strict && env.ctx.builtinErrors.length > 0) throw env.ctx.builtinErrors[0];
  return rows;
}
