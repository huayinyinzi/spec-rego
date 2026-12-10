// Body and literal parsing for L003-parser: literals, `with` modifiers, separators.

import { CODES } from '../core/errors.js';
import { syntaxOf } from '../core/registry.js';
import { ASSIGN, UNIFY, tokenKey } from '../core/syntax.js';
import { makeBuiltinRef, parseRefSuffixes, parseTermImpl, tryCommaIn } from './expr.js';

const DANGLING_KEYWORDS = new Set(['not', 'some', 'every']);

function parseWithTarget(p) {
  const start = p.peek();
  if (start.type !== 'ident' && !(start.type === 'keyword' && p.peek(1).value === '.')) {
    p.fail('expected ref after "with"');
  }
  p.next();
  const base = { kind: 'Ref', text: start.text, head: { kind: 'Var', name: start.value, text: start.text }, path: [] };
  return parseRefSuffixes(p, base, start, false);
}

function parseWithModifiers(p) {
  const mods = [];
  while (p.accept('with')) {
    const target = parseWithTarget(p);
    p.expect('as');
    const value = parseTermImpl(p, 0);
    mods.push({ target, value });
  }
  return mods;
}

function parseExprLiteral(p, start) {
  let term = tryCommaIn(p, parseTermImpl(p, 0));
  if (p.at('=') || p.at(':=')) {
    const op = p.next();
    const right = parseTermImpl(p, 0);
    const fnName = op.value === ':=' ? ASSIGN : UNIFY;
    term = { kind: 'Call', text: p.text(start), fn: makeBuiltinRef(fnName), args: [term, right], target: null, infix: op.value };
  }
  return { kind: 'Expr', text: p.text(start), term, negated: false, with: [] };
}

function parseVarTerm(p) {
  const tok = p.peek();
  if (tok.type !== 'ident') p.fail('expected variable');
  p.next();
  return { kind: 'Var', name: tok.value, text: tok.text };
}

// Fallback literal forms (not / some / some-in / every) when their syntax leaf is a stub.
function parseKeywordLiteral(p, start) {
  if (start.value === 'not') {
    p.next();
    const inner = parseExprLiteral(p, start);
    return { ...inner, negated: true, text: p.text(start) };
  }
  if (start.value === 'some') {
    p.next();
    const first = parseVarTerm(p);
    if (p.accept('in')) {
      const domain = parseTermImpl(p, 0);
      return { kind: 'SomeIn', text: p.text(start), key: null, value: first, domain, negated: false, with: [] };
    }
    if (p.at(',')) {
      const mark = p.mark();
      p.next();
      const second = parseVarTerm(p);
      if (p.accept('in')) {
        const domain = parseTermImpl(p, 0);
        return { kind: 'SomeIn', text: p.text(start), key: first, value: second, domain, negated: false, with: [] };
      }
      p.reset(mark);
      const vars = [first];
      while (p.accept(',')) vars.push(parseVarTerm(p));
      return { kind: 'Some', text: p.text(start), vars, negated: false, with: [] };
    }
    return { kind: 'Some', text: p.text(start), vars: [first], negated: false, with: [] };
  }
  if (start.value === 'every') {
    p.next();
    const first = parseVarTerm(p);
    let key = null;
    let value = first;
    if (p.accept(',')) {
      key = first;
      value = parseVarTerm(p);
    }
    p.expect('in');
    const domain = parseTermImpl(p, 0);
    p.expect('{');
    const body = parseBodyImpl(p, '}');
    return { kind: 'Every', text: p.text(start), key, value, domain, body, negated: false, with: [] };
  }
  return null;
}

export function parseLiteralImpl(p) {
  const start = p.peek();
  const key = tokenKey(start);
  if (start.type === 'keyword' && DANGLING_KEYWORDS.has(start.value)) {
    const after = p.peek(1);
    if (after.type === 'eof' || after.value === '}' || after.value === ';') {
      p.fail(`unexpected ${after.type === 'eof' ? 'eof' : JSON.stringify(after.value)} token after "${start.value}"`);
    }
  }
  const litFn = syntaxOf('literal', key);
  let lit;
  if (litFn !== undefined) {
    const mark = p.mark();
    try {
      lit = litFn(p, p.next());
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
      p.reset(mark);
      lit = parseKeywordLiteral(p, start);
      if (lit === null) throw err;
    }
  } else {
    lit = parseExprLiteral(p, start);
  }
  const mods = parseWithModifiers(p);
  if (mods.length > 0) {
    lit = { ...lit, with: [...lit.with, ...mods], text: p.text(start) };
  }
  const next = p.peek();
  if (next.type === 'ident' && p.logic.has(next.value)) {
    const logicFn = syntaxOf('logic', next.value);
    if (logicFn !== undefined) return logicFn(p, lit, p.next());
  }
  return lit;
}

export function parseBodyImpl(p, close) {
  const literals = [];
  if (p.at(close)) {
    if (close === 'eof') return literals;
    p.expect(close);
    return literals;
  }
  for (;;) {
    literals.push(parseLiteralImpl(p));
    if (p.at(close)) break;
    if (p.accept(';')) {
      if (p.at(close)) p.fail('unexpected trailing semicolon');
    } else if (!p.peek().nl && close !== 'eof') {
      p.fail('expected ";" or newline between expressions');
    }
  }
  p.expect(close);
  return literals;
}
