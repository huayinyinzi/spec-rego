// Helper scanners for L002-lexer: strings, raw strings and numbers.

import { CODES, regoError } from '../core/errors.js';
import { num } from '../core/number.js';

const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const HEX4 = /^[0-9a-fA-F]{4}$/;
const isDigit = (c) => c >= '0' && c <= '9';
const isIdentStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';

function failParse(msg) {
  throw regoError(CODES.parse, msg);
}

function readEscape(s) {
  if (s.eof()) failParse('unterminated string');
  const ch = s.advance();
  if (ESCAPES[ch] !== undefined) return ESCAPES[ch];
  if (ch !== 'u') failParse(`invalid escape \\${ch}`);
  const hex = s.source.slice(s.pos, s.pos + 4);
  if (!HEX4.test(hex)) failParse('invalid \\u escape');
  for (let i = 0; i < 4; i++) s.advance();
  return String.fromCharCode(parseInt(hex, 16));
}

export function scanString(s, nl) {
  const { pos: start, line, col } = s;
  s.advance(); // opening "
  let out = '';
  while (!s.eof()) {
    const ch = s.peek();
    if (ch === '"') {
      s.advance();
      return { type: 'string', value: out.toWellFormed(), text: s.source.slice(start, s.pos), start, end: s.pos, line, col, nl };
    }
    if (ch === '\n') failParse('invalid newline in string');
    if (ch.charCodeAt(0) < 0x20 && ch !== '\r' && ch !== '\t') failParse('invalid control character in string');
    if (ch === '\\') {
      s.advance();
      out += readEscape(s);
    } else {
      out += s.advance();
    }
  }
  failParse('unterminated string');
}

export function scanRawString(s, nl) {
  const { pos: start, line, col } = s;
  s.advance(); // opening `
  const bodyStart = s.pos;
  while (!s.eof()) {
    const ch = s.advance();
    if (ch === '`') {
      const value = s.source.slice(bodyStart, s.pos - 1);
      return { type: 'string', value, text: s.source.slice(start, s.pos), start, end: s.pos, line, col, nl };
    }
  }
  failParse('unterminated raw string');
}

function scanExponent(s) {
  if (s.peek() !== 'e' && s.peek() !== 'E') return;
  s.advance();
  if (s.peek() === '+' || s.peek() === '-') s.advance();
  if (!isDigit(s.peek())) failParse('invalid number exponent');
  while (isDigit(s.peek())) s.advance();
}

export function scanNumber(s, nl) {
  const { pos: start, line, col } = s;
  if (s.peek() === '0') {
    s.advance();
    if (isDigit(s.peek())) failParse('leading zero in number');
  } else {
    while (isDigit(s.peek())) s.advance();
  }
  if (s.peek() === '.') {
    s.advance();
    if (!isDigit(s.peek())) failParse('invalid decimal point in number');
    while (isDigit(s.peek())) s.advance();
  }
  scanExponent(s);
  if (isIdentStart(s.peek())) failParse('invalid character after number');
  const text = s.source.slice(start, s.pos);
  return { type: 'number', value: num(text), text, start, end: s.pos, line, col, nl };
}
