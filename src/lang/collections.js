// L014-collections: Array, object and set terms: `[…]`, `{k: v}`, `{a, b}`, `set()`, any value as a key, their
// elements evaluated in OPA term order (DESIGN.md "Values", "The parser", "Where OPA v1.23.0 decides").

import { walk } from '../core/ast-walk.js';
import { afterStages } from '../core/compile.js';
import { CODES, RegoError } from '../core/errors.js';
import { evaluate } from '../core/eval.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { arrayOf, compare, compareStrings, objectOf, setOf, typeName } from '../core/value.js';

const SCALAR_RANK = { null: 0, boolean: 1, number: 2, string: 3 };
const KIND_RANK = {
  Var: 4,
  Ref: 5,
  ArrayTerm: 6,
  ObjectTerm: 7,
  SetTerm: 8,
  ArrayCompr: 9,
  ObjectCompr: 10,
  SetCompr: 11,
  Call: 12,
  Template: 13,
};
const COLLECTION_KINDS = new Set(['ArrayTerm', 'ObjectTerm', 'SetTerm']);

function termRank(t) {
  if (t.kind === 'Scalar') return SCALAR_RANK[typeName(t.value)];
  return KIND_RANK[t.kind] ?? 14;
}

function compareList(as, bs) {
  const len = Math.min(as.length, bs.length);
  for (let i = 0; i < len; i += 1) {
    const c = compareTerms(as[i], bs[i]);
    if (c !== 0) return c;
  }
  return Math.sign(as.length - bs.length);
}

function compareObjects(a, b) {
  const xs = [...a.entries].sort((p, q) => compareTerms(p[0], q[0]));
  const ys = [...b.entries].sort((p, q) => compareTerms(p[0], q[0]));
  const len = Math.min(xs.length, ys.length);
  for (let i = 0; i < len; i += 1) {
    const ck = compareTerms(xs[i][0], ys[i][0]);
    if (ck !== 0) return ck;
    const cv = compareTerms(xs[i][1], ys[i][1]);
    if (cv !== 0) return cv;
  }
  return Math.sign(xs.length - ys.length);
}

function compareSets(a, b) {
  const xs = [...a.items].sort(compareTerms);
  const ys = [...b.items].sort(compareTerms);
  return compareList(xs, ys);
}

function compareTerms(a, b) {
  if (a === b) return 0;
  const ra = termRank(a);
  const rb = termRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (a.kind === 'Scalar') return compare(a.value, b.value);
  if (a.kind === 'Var') return compareStrings(a.name, b.name);
  if (a.kind === 'Ref') {
    const ch = compareTerms(a.head, b.head);
    return ch !== 0 ? ch : compareList(a.path, b.path);
  }
  if (a.kind === 'ArrayTerm') return compareList(a.items, b.items);
  if (a.kind === 'ObjectTerm') return compareObjects(a, b);
  if (a.kind === 'SetTerm') return compareSets(a, b);
  if (a.kind === 'Call') {
    const cf = compareTerms(a.fn, b.fn);
    return cf !== 0 ? cf : compareList(a.args, b.args);
  }
  return compareStrings(a.text ?? '', b.text ?? '');
}

function dedupeItems(items) {
  const out = [];
  for (const item of items) {
    if (!out.some((prev) => compareTerms(prev, item) === 0)) out.push(item);
  }
  return out;
}

function dedupeEntries(entries) {
  const out = [];
  for (const [k, v] of entries) {
    const idx = out.findIndex(([pk]) => compareTerms(pk, k) === 0);
    if (idx === -1) out.push([k, v]);
    else out[idx] = [out[idx][0], v];
  }
  return out;
}

function parseCompr(p, kind, first, open) {
  const fn = syntaxOf('comprehension', kind);
  if (fn === undefined) p.fail('comprehensions are not supported here');
  return fn(p, first, open);
}

function parseEmptySet(p, token) {
  p.expect('(');
  p.expect(')');
  return { kind: 'SetTerm', text: p.text(token), items: [] };
}

function parseListRest(p, first, close) {
  const items = [first];
  while (p.accept(',')) {
    if (p.accept(close)) return items;
    items.push(p.parseTerm(0));
  }
  p.expect(close);
  return items;
}

function parseArray(p, open) {
  if (p.accept(']')) return { kind: 'ArrayTerm', text: p.text(open), items: [] };
  const first = p.parseTerm(0);
  if (p.accept('|')) return parseCompr(p, 'array', first, open);
  const items = parseListRest(p, first, ']');
  return { kind: 'ArrayTerm', text: p.text(open), items };
}

function parseObjectRest(p, firstKey, firstVal) {
  const entries = [[firstKey, firstVal]];
  while (p.accept(',')) {
    if (p.accept('}')) return entries;
    const key = p.parseTerm(0);
    p.expect(':');
    entries.push([key, p.parseTerm(0)]);
  }
  p.expect('}');
  return entries;
}

function parseBrace(p, open) {
  if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(open), entries: [] };
  const first = p.parseTerm(0);
  if (p.accept(':')) {
    const firstVal = p.parseTerm(0);
    if (p.accept('|')) return parseCompr(p, 'object', [first, firstVal], open);
    const entries = dedupeEntries(parseObjectRest(p, first, firstVal));
    return { kind: 'ObjectTerm', text: p.text(open), entries };
  }
  if (p.accept('|')) return parseCompr(p, 'set', first, open);
  const items = dedupeItems(parseListRest(p, first, '}'));
  return { kind: 'SetTerm', text: p.text(open), items };
}

function isReady(term, env) {
  if (term.kind === 'Var') return env.isBound(term.name);
  if (term.kind === 'Ref') {
    const headOk = term.head.kind === 'Var'
      ? term.head.name === 'data' || term.head.name === 'input' || env.isBound(term.head.name)
      : isReady(term.head, env);
    return headOk && term.path.every((s) => s.kind === 'Var' || isReady(s, env));
  }
  if (term.kind === 'Call') return term.args.every((a) => isReady(a, env));
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') return term.items.every((x) => isReady(x, env));
  if (term.kind === 'ObjectTerm') return term.entries.every(([k, v]) => isReady(k, env) && isReady(v, env));
  return true;
}

function pickSlot(terms, pending, env) {
  for (const idx of pending) {
    if (isReady(terms[idx], env)) return idx;
  }
  for (const idx of pending) {
    if (COLLECTION_KINDS.has(terms[idx].kind)) return idx;
  }
  return -1;
}

function* evalSlots(terms, pending, values, env) {
  if (pending.length === 0) {
    yield [values, env];
    return;
  }
  const slot = pickSlot(terms, pending, env);
  if (slot === -1) return;
  const rest = pending.filter((i) => i !== slot);
  try {
    for (const [val, e] of evaluate(terms[slot], env)) {
      const next = values.slice();
      next[slot] = val;
      yield* evalSlots(terms, rest, next, e);
    }
  } catch (err) {
    // A builtin error inside a collection element makes the whole term undefined (OPA), unless strict.
    if (!(err instanceof RegoError) || (err.code !== CODES.evalType && err.code !== CODES.evalBuiltin)) throw err;
    env.ctx.builtinErrors.push(err);
    if (env.ctx.strict) throw err;
  }
}

function* evalArray(node, env) {
  const pending = node.items.map((_, i) => i);
  for (const [vals, e] of evalSlots(node.items, pending, new Array(node.items.length), env)) {
    yield [arrayOf(vals), e];
  }
}

function* evalSet(node, env) {
  const sorted = [...node.items].sort(compareTerms);
  const pending = sorted.map((_, i) => i);
  for (const [vals, e] of evalSlots(sorted, pending, new Array(sorted.length), env)) {
    yield [setOf(vals), e];
  }
}

function* evalObject(node, env) {
  const sorted = [...node.entries].sort((a, b) => compareTerms(a[0], b[0]));
  const flat = [];
  for (const [k, v] of sorted) flat.push(k, v);
  const pending = flat.map((_, i) => i);
  for (const [vals, e] of evalSlots(flat, pending, new Array(flat.length), env)) {
    const pairs = [];
    for (let i = 0; i < vals.length; i += 2) pairs.push([vals[i], vals[i + 1]]);
    yield [objectOf(pairs), e];
  }
}

defineSyntax('term', '[', parseArray);
defineSyntax('term', '{', parseBrace);
defineSyntax('term', 'set()', parseEmptySet);
defineNode('ArrayTerm', evalArray);
defineNode('ObjectTerm', evalObject);
defineNode('SetTerm', evalSet);

function termText(t) {
  if (t.kind === 'Scalar') {
    if (typeof t.value === 'string') return JSON.stringify(t.value);
    return isNumberText(t) ? t.value.text : String(t.value);
  }
  if (t.kind === 'Var') return t.name;
  if (t.kind === 'ArrayTerm') return `[${t.items.map(termText).join(', ')}]`;
  if (t.kind === 'SetTerm') {
    if (t.items.length === 0) return 'set()';
    return `{${[...t.items].sort(compareTerms).map(termText).join(', ')}}`;
  }
  if (t.kind === 'ObjectTerm') {
    const entries = [...t.entries].sort((a, b) => compareTerms(a[0], b[0]));
    return `{${entries.map(([k, v]) => `${termText(k)}: ${termText(v)}`).join(', ')}}`;
  }
  if (t.kind === 'Ref') {
    let text = termText(t.head);
    for (const seg of t.path) {
      if (seg.kind === 'Scalar' && typeof seg.value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg.value)) {
        text += `.${seg.value}`;
      } else {
        text += `[${termText(seg)}]`;
      }
    }
    return text;
  }
  return t.text ?? '';
}

function isNumberText(t) {
  return t.value !== null && typeof t.value === 'object' && typeof t.value.text === 'string';
}

// A set cannot be a ref operand, nor a ref head with segments: OPA's type checker refuses the ref whole.
afterStages((program) => {
  const errors = [];
  walk([...program.modules, ...(program.query ?? [])], (node) => {
    if (node.kind !== 'Ref' || node.path.length === 0) return;
    const seg = node.path[0];
    const badObjectKey = (node.head.kind === 'ObjectTerm' || node.head.kind === 'ArrayTerm')
      && node.path.some((s2, i) => s2.kind === 'SetTerm'
        && node.path.slice(0, i).every((p2) => p2.kind === 'Scalar' && typeof p2.value === 'string'));
    const badSetMember = node.head.kind === 'SetTerm'
      && !node.head.items.some((item) => item.kind === seg.kind
        && (seg.kind !== 'Scalar' || typeName(item.value) === typeName(seg.value)));
    if (badObjectKey || badSetMember) {
      errors.push({ code: CODES.type, message: `undefined ref: ${termText(node)}` });
    }
  });
  if (errors.length > 0) throw new RegoError(errors);
});
