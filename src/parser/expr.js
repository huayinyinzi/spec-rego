// Expression, term, ref, call and collection parsing for L003-parser.

import { CODES } from '../core/errors.js';
import { num } from '../core/number.js';
import { syntaxOf } from '../core/registry.js';
import { INFIX, ROOT_DOCUMENTS, tokenKey } from '../core/syntax.js';

const ROOT_SET = new Set(ROOT_DOCUMENTS);

export function makeBuiltinRef(name) {
  return { kind: 'Ref', text: name, head: { kind: 'Var', name, text: name }, path: [] };
}

function asCallFn(node) {
  if (node.kind === 'Ref') return node;
  if (node.kind === 'Var') return { kind: 'Ref', text: node.text, head: node, path: [] };
  return null;
}

export function tryCommaIn(p, left) {
  if (!p.at(',')) return left;
  const infixIn = syntaxOf('infix', 'in');
  if (infixIn === undefined) return left;
  const mark = p.mark();
  const comma = p.next();
  let res;
  try {
    res = infixIn(p, left, comma);
  } catch (err) {
    if (err?.code !== CODES.notImplemented) throw err;
    p.reset(mark);
    p.next();
    const second = parseTermImpl(p, INFIX.in.power + 1);
    if (!p.at('in')) {
      p.reset(mark);
      return left;
    }
    p.next();
    const right = parseTermImpl(p, INFIX.in.power + 1);
    return {
      kind: 'Call',
      text: `${left.text}, ${second.text} in ${right.text}`,
      fn: makeBuiltinRef('internal.member_3'),
      args: [left, second, right],
      target: null,
      infix: 'in',
    };
  }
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
  if (next.value === '(') p.fail('unexpected token after "-"');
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
    if (setFn !== undefined) {
      const mark = p.mark();
      try {
        return parseRefSuffixes(p, setFn(p, p.next()), tok, false);
      } catch (err) {
        if (err?.code !== CODES.notImplemented) throw err;
        p.reset(mark);
      }
    }
    p.next();
    p.next();
    p.next();
    return parseRefSuffixes(p, { kind: 'SetTerm', text: 'set()', items: [] }, tok, false);
  }
  p.next();
  const name = tok.value === '_' ? p.freshWildcard() : tok.value;
  let base = { kind: 'Var', name, text: tok.text };
  if (ROOT_SET.has(tok.value)) base = { kind: 'Ref', text: tok.text, head: base, path: [] };
  return parseRefSuffixes(p, base, tok, true);
}

function parseParenOperand(p, tok) {
  p.next();
  const inner = tryCommaIn(p, parseTermImpl(p, 0));
  p.expect(')');
  if (!(p.adjacent() && (p.at('.') || p.at('[') || p.at('(')))) return inner;
  if (inner.kind === 'Var') return parseRefSuffixes(p, inner, tok, true);
  p.fail('cannot index or call parenthesized expression');
}

function comprehension(p, kind, first, tok) {
  const fn = syntaxOf('comprehension', kind);
  if (fn === undefined) p.fail('comprehensions are not supported here');
  return fn(p, first, tok);
}

function parseArrayTerm(p, tok) {
  p.next();
  if (p.accept(']')) return { kind: 'ArrayTerm', text: p.text(tok), items: [] };
  const first = parseTermImpl(p, 0);
  if (p.accept('|')) return comprehension(p, 'array', first, tok);
  const items = [first];
  while (p.accept(',')) {
    if (p.accept(']')) return { kind: 'ArrayTerm', text: p.text(tok), items };
    items.push(parseTermImpl(p, 0));
  }
  p.expect(']');
  return { kind: 'ArrayTerm', text: p.text(tok), items };
}

function parseBraceTerm(p, tok) {
  p.next();
  if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries: [] };
  const first = parseTermImpl(p, 0);
  if (p.accept(':')) {
    const firstValue = parseTermImpl(p, 0);
    if (p.accept('|')) return comprehension(p, 'object', [first, firstValue], tok);
    const entries = [[first, firstValue]];
    while (p.accept(',')) {
      if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries };
      const k = parseTermImpl(p, 0);
      p.expect(':');
      entries.push([k, parseTermImpl(p, 0)]);
    }
    p.expect('}');
    return { kind: 'ObjectTerm', text: p.text(tok), entries };
  }
  if (p.accept('|')) return comprehension(p, 'set', first, tok);
  const items = [first];
  while (p.accept(',')) {
    if (p.accept('}')) return { kind: 'SetTerm', text: p.text(tok), items };
    items.push(parseTermImpl(p, 0));
  }
  p.expect('}');
  return { kind: 'SetTerm', text: p.text(tok), items };
}

function parseCollection(p, tok) {
  return tok.value === '[' ? parseArrayTerm(p, tok) : parseBraceTerm(p, tok);
}

function invokeTermSyntax(p, tok, termFn) {
  const mark = p.mark();
  try {
    return termFn(p, p.next());
  } catch (err) {
    if (err?.code !== CODES.notImplemented || (tok.value !== '[' && tok.value !== '{')) throw err;
    p.reset(mark);
    return parseCollection(p, tok);
  }
}

function isScalarToken(tok) {
  return tok.type === 'number' || tok.type === 'string'
    || (tok.type === 'keyword' && (tok.value === 'true' || tok.value === 'false' || tok.value === 'null'));
}

function parseOperand(p) {
  const tok = p.peek();
  if (isScalarToken(tok)) return parseScalar(p, tok);
  if (tok.type === 'keyword' && tok.value === 'contains' && p.peek(1).value === '(' && p.peek(1).start === tok.end) {
    return parseIdentOperand(p, { ...tok, type: 'ident' });
  }
  if (tok.type === 'punct' && tok.value === '-') return parseUnaryMinus(p, tok);
  if (tok.type === 'punct' && tok.value === '(') return parseParenOperand(p, tok);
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
      const mark = p.mark();
      try {
        left = custom(p, left, p.next());
        continue;
      } catch (err) {
        if (err?.code !== CODES.notImplemented) throw err;
        p.reset(mark);
      }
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
