// Expression, term, ref, call and body parsing for L003-parser.

import { CODES } from '../core/errors.js';
import { num } from '../core/number.js';
import { syntaxOf } from '../core/registry.js';
import { ASSIGN, INFIX, ROOT_DOCUMENTS, UNIFY, tokenKey } from '../core/syntax.js';

const ROOT_SET = new Set(ROOT_DOCUMENTS);

export function makeBuiltinRef(name) {
  return { kind: 'Ref', text: name, head: { kind: 'Var', name, text: name }, path: [] };
}

function asCallFn(node) {
  if (node.kind === 'Ref') return node;
  if (node.kind === 'Var') return { kind: 'Ref', text: node.text, head: node, path: [] };
  return null;
}

function tryCommaIn(p, left) {
  if (!p.at(',')) return left;
  const infixIn = syntaxOf('infix', 'in');
  if (infixIn === undefined) return left;
  const mark = p.mark();
  const comma = p.next();
  const res = infixIn(p, left, comma);
  if (res === null) {
    p.reset(mark);
    return left;
  }
  return res;
}

export function parseCallArgs(p) {
  const args = [];
  if (p.accept(')')) return args;
  for (;;) {
    args.push(p.parseTerm(0));
    if (p.accept(')')) return args;
    p.expect(',');
    if (p.accept(')')) return args;
  }
}

function appendRefSegment(cur, seg, text) {
  if (cur.kind === 'Ref') {
    return { kind: 'Ref', text, head: cur.head, path: [...cur.path, seg] };
  }
  return { kind: 'Ref', text, head: cur, path: [seg] };
}

export function parseRefSuffixes(p, base, startTok, allowCall) {
  let cur = base;
  for (;;) {
    if (p.at('.') && p.adjacent()) {
      p.next();
      const seg = p.peek();
      if (!p.adjacent() || (seg.type !== 'ident' && seg.type !== 'keyword')) p.fail('expected field name after "."');
      p.next();
      cur = appendRefSegment(cur, { kind: 'Scalar', value: seg.value, text: seg.text }, p.text(startTok));
    } else if (p.at('[') && p.adjacent()) {
      p.next();
      const idx = p.parseTerm(0);
      p.expect(']');
      cur = appendRefSegment(cur, idx, p.text(startTok));
    } else if (allowCall && p.at('(') && p.adjacent()) {
      const fn = asCallFn(cur);
      if (fn === null) break;
      p.next();
      const args = parseCallArgs(p);
      cur = { kind: 'Call', text: p.text(startTok), fn, args, target: null, infix: null };
    } else {
      break;
    }
  }
  return cur;
}

function parseScalar(p, tok) {
  p.next();
  if (tok.type === 'number' || tok.type === 'string') return { kind: 'Scalar', value: tok.value, text: tok.text };
  if (tok.value === 'true') return { kind: 'Scalar', value: true, text: 'true' };
  if (tok.value === 'false') return { kind: 'Scalar', value: false, text: 'false' };
  return { kind: 'Scalar', value: null, text: 'null' };
}

function parseUnaryMinus(p, tok) {
  p.next();
  const next = p.peek();
  if (next.type === 'number') {
    p.next();
    const negText = `-${next.text}`;
    return { kind: 'Scalar', value: num(negText), text: p.text(tok) };
  }
  const rhs = parseOperand(p);
  return {
    kind: 'Call',
    text: p.text(tok),
    fn: makeBuiltinRef('minus'),
    args: [{ kind: 'Scalar', value: num('0'), text: '0' }, rhs],
    target: null,
    infix: null,
  };
}

function parseIdentOperand(p, tok) {
  if (tok.type === 'ident' && tok.value === 'set' && p.peek(1).value === '(' && !p.peek(1).nl && p.peek(2).value === ')') {
    const setFn = syntaxOf('term', 'set()');
    if (setFn !== undefined) return parseRefSuffixes(p, setFn(p, p.next()), tok, false);
  }
  p.next();
  const name = tok.value === '_' ? p.freshWildcard() : tok.value;
  let base = { kind: 'Var', name, text: tok.text };
  if (ROOT_SET.has(tok.value)) base = { kind: 'Ref', text: tok.text, head: base, path: [] };
  return parseRefSuffixes(p, base, tok, true);
}

function parseParenOperand(p) {
  p.next();
  const inner = tryCommaIn(p, parseTermImpl(p, 0));
  p.expect(')');
  if (p.adjacent() && (p.at('.') || p.at('[') || p.at('('))) p.fail('cannot index or call parenthesized expression');
  return inner;
}

function validateTail(p, close, isObj) {
  while (!p.accept(close)) {
    p.expect(',');
    if (p.accept(close)) return;
    parseTermImpl(p, 0);
    if (isObj) {
      p.expect(':');
      parseTermImpl(p, 0);
    }
  }
}

function validateArray(p) {
  p.next();
  if (p.accept(']')) return;
  p.accept(',');
  if (p.accept(']')) return;
  const mark = p.mark();
  parseTermImpl(p, 40);
  if (p.accept('|')) return parseBodyImpl(p, ']');
  p.reset(mark);
  parseTermImpl(p, 0);
  validateTail(p, ']', false);
}

function validateBrace(p) {
  p.next();
  if (p.accept('}')) return;
  const mark = p.mark();
  parseTermImpl(p, 40);
  const isObj = p.accept(':') !== null;
  if (isObj) parseTermImpl(p, 40);
  if (p.accept('|')) return parseBodyImpl(p, '}');
  p.reset(mark);
  parseTermImpl(p, 0);
  if (isObj) {
    p.expect(':');
    parseTermImpl(p, 0);
  }
  validateTail(p, '}', isObj);
}

function invokeTermSyntax(p, tok, termFn) {
  const mark = p.mark();
  try {
    return termFn(p, p.next());
  } catch (err) {
    if (err?.code !== CODES.notImplemented || (tok.value !== '[' && tok.value !== '{')) throw err;
    p.reset(mark);
    p.validating += 1;
    try {
      if (tok.value === '[') validateArray(p);
      else validateBrace(p);
    } finally {
      p.validating -= 1;
    }
    if (p.validating > 0) return { kind: 'Scalar', value: null, text: p.text(tok) };
    throw err;
  }
}

function parseOperand(p) {
  const tok = p.peek();
  if (tok.type === 'number' || tok.type === 'string') return parseScalar(p, tok);
  if (tok.type === 'keyword' && (tok.value === 'true' || tok.value === 'false' || tok.value === 'null')) {
    return parseScalar(p, tok);
  }
  if (tok.type === 'punct' && tok.value === '-') return parseUnaryMinus(p, tok);
  if (tok.type === 'punct' && tok.value === '(') return parseParenOperand(p);
  if (tok.type === 'ident' || (tok.type === 'keyword' && p.peek(1).value === '.' && p.peek(1).start === tok.end)) {
    return parseIdentOperand(p, tok);
  }
  const termFn = syntaxOf('term', tokenKey(tok));
  if (termFn !== undefined) {
    return parseRefSuffixes(p, invokeTermSyntax(p, tok, termFn), tok, false);
  }
  p.fail(`unexpected token ${JSON.stringify(tok.text || tok.type)}`);
}

export function parseTermImpl(p, minPower = 0) {
  const start = p.peek();
  let left = parseOperand(p);
  for (;;) {
    const tok = p.peek();
    const info = tok.type === 'punct' || tok.type === 'keyword' ? INFIX[tok.value] : undefined;
    if (info === undefined || info.power < minPower) break;
    const custom = syntaxOf('infix', tok.value);
    if (custom !== undefined) {
      left = custom(p, left, p.next());
      continue;
    }
    p.next();
    const right = parseTermImpl(p, info.power + 1);
    left = {
      kind: 'Call',
      text: p.text(start),
      fn: makeBuiltinRef(info.builtin),
      args: [left, right],
      target: null,
      infix: tok.value,
    };
  }
  return left;
}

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
    if (close === 'eof') p.fail('empty query');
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
