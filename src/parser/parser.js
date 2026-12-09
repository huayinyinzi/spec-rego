// L003-parser: The parser core for Rego v1 (DESIGN.md "The parser" and "The AST").

import { CODES, regoError } from '../core/errors.js';
import { tokenKey } from '../core/syntax.js';
import { tokenize } from '../lexer/lexer.js';
import { parseBodyImpl, parseLiteralImpl } from './body.js';
import { parseRefSuffixes, parseTermImpl } from './expr.js';
import { parseModuleImpl } from './module.js';

class Parser {
  constructor(source, tokens, comments) {
    this.source = source;
    this.tokens = tokens;
    this.comments = comments;
    this.pos = 0;
    this.wildcardCount = 0;
    this.logic = new Set();
    this.validating = 0;
  }

  peek(n = 0) {
    const idx = this.pos + n;
    return idx < this.tokens.length ? this.tokens[idx] : this.tokens[this.tokens.length - 1];
  }

  next() {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  at(key) {
    return tokenKey(this.peek()) === key;
  }

  adjacent() {
    const prev = this.pos > 0 ? this.tokens[this.pos - 1] : null;
    return prev !== null && this.peek().start === prev.end;
  }

  accept(key) {
    return this.at(key) ? this.next() : null;
  }

  expect(key) {
    if (this.at(key)) return this.next();
    this.fail(`expected ${JSON.stringify(key)}, got ${JSON.stringify(this.peek().text || this.peek().type)}`);
  }

  fail(message) {
    throw regoError(CODES.parse, message);
  }

  mark() {
    return { pos: this.pos, wildcardCount: this.wildcardCount };
  }

  reset(m) {
    this.pos = m.pos;
    this.wildcardCount = m.wildcardCount;
  }

  text(fromToken) {
    const prev = this.pos > 0 ? this.tokens[this.pos - 1] : null;
    if (prev === null || prev.end < fromToken.start) return '';
    return this.source.slice(fromToken.start, prev.end);
  }

  freshWildcard() {
    const n = this.wildcardCount;
    this.wildcardCount += 1;
    return `_$${n}`;
  }

  parseTerm(minPower = 0) {
    return parseTermImpl(this, minPower);
  }

  parseLiteral() {
    return parseLiteralImpl(this);
  }

  parseBody(close) {
    return parseBodyImpl(this, close);
  }

  parseRef(head) {
    const start = this.pos > 0 ? this.tokens[this.pos - 1] : this.peek();
    return parseRefSuffixes(this, head, start, false);
  }
}

/** parseModule(text, index): the Module node of the Rego source `text` at `index`. */
export function parseModule(text, index = 0) {
  const { tokens, comments } = tokenize(text);
  const p = new Parser(text, tokens, comments);
  return parseModuleImpl(p, index);
}

/** parseQuery(text): the body (an array of literals) of the query `text`. */
export function parseQuery(text) {
  const { tokens, comments } = tokenize(text);
  const p = new Parser(text, tokens, comments);
  return parseBodyImpl(p, 'eof');
}
