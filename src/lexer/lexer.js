// L002-lexer: The lexer for Rego v1 (DESIGN.md "Tokens").

import { CODES, regoError } from '../core/errors.js';
import { lexemeOf } from '../core/registry.js';
import { KEYWORDS, PUNCTUATION } from '../core/syntax.js';
import { scanNumber, scanRawString, scanString } from './scan.js';

const KEYWORD_SET = new Set(KEYWORDS);
const isDigit = (c) => c >= '0' && c <= '9';
const isIdentStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdentPart = (c) => isIdentStart(c) || isDigit(c);

class Scanner {
  constructor(source) {
    this.source = source;
    this.pos = 0;
    this.line = 1;
    this.col = 1;
  }

  eof() {
    return this.pos >= this.source.length;
  }

  peek(offset = 0) {
    return this.source[this.pos + offset] ?? '';
  }

  advance() {
    const ch = this.source[this.pos++];
    if (ch === '\n') {
      this.line += 1;
      this.col = 1;
    } else if (ch === '\r') {
      if (this.source[this.pos] === '\n') this.pos += 1;
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
    return ch;
  }

  fail(message) {
    throw regoError(CODES.parse, message);
  }
}

function skipWhitespaceAndComments(s, comments) {
  let nl = false;
  while (!s.eof()) {
    const ch = s.peek();
    if (ch === ' ' || ch === '\t') {
      s.advance();
    } else if (ch === '\n' || ch === '\r') {
      s.advance();
      nl = true;
    } else if (ch === '#') {
      const { pos: start, line, col } = s;
      while (!s.eof() && s.peek() !== '\n' && s.peek() !== '\r') s.advance();
      comments.push({ text: s.source.slice(start, s.pos), line, col });
    } else {
      break;
    }
  }
  return nl;
}

function scanIdent(s, nl) {
  const { pos: start, line, col } = s;
  while (!s.eof() && isIdentPart(s.peek())) s.advance();
  const text = s.source.slice(start, s.pos);
  const type = KEYWORD_SET.has(text) ? 'keyword' : 'ident';
  return { type, value: text, text, start, end: s.pos, line, col, nl };
}

function scanPunct(s, nl) {
  for (const p of PUNCTUATION) {
    if (s.source.startsWith(p, s.pos)) {
      const { pos: start, line, col } = s;
      for (let i = 0; i < p.length; i++) s.advance();
      return { type: 'punct', value: p, text: p, start, end: s.pos, line, col, nl };
    }
  }
  return null;
}

function nextToken(s, nl) {
  const ch = s.peek();
  if (ch === '"') return scanString(s, nl);
  if (ch === '`') return scanRawString(s, nl);
  if (isDigit(ch)) return scanNumber(s, nl);
  if (isIdentStart(ch)) return scanIdent(s, nl);
  const punct = scanPunct(s, nl);
  if (punct !== null) return punct;
  const lex = lexemeOf(ch);
  if (lex !== undefined && (ch !== '$' || s.peek(1) === '"' || s.peek(1) === '`')) return lex(s, nl);
  s.fail(`unexpected character ${JSON.stringify(ch)}`);
}

/** tokenize(text): the tokens of `text`, ending with one `eof` token, and its comments: {tokens, comments}. */
export function tokenize(text) {
  if (typeof text !== 'string') throw regoError(CODES.parse, 'source must be a string');
  const s = new Scanner(text);
  if (s.peek() === '\uFEFF') s.advance();
  const tokens = [];
  const comments = [];
  let hasToken = false;
  for (;;) {
    const sawNl = skipWhitespaceAndComments(s, comments);
    const nl = hasToken && sawNl;
    if (s.eof()) {
      tokens.push({ type: 'eof', value: null, text: '', start: s.pos, end: s.pos, line: s.line, col: s.col, nl });
      return { tokens, comments };
    }
    tokens.push(nextToken(s, nl));
    hasToken = true;
  }
}
