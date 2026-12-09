// Body and literal parsing for L003-parser: literals, `with` modifiers, separators.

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
    lit = litFn(p, p.next());
  } else {
    let term = tryCommaIn(p, parseTermImpl(p, 0));
    if (p.at('=') || p.at(':=')) {
      const op = p.next();
      const right = parseTermImpl(p, 0);
      const fnName = op.value === ':=' ? ASSIGN : UNIFY;
      term = { kind: 'Call', text: p.text(start), fn: makeBuiltinRef(fnName), args: [term, right], target: null, infix: op.value };
    }
    lit = { kind: 'Expr', text: p.text(start), term, negated: false, with: [] };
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
