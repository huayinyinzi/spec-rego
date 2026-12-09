// The Rego text of a value (DESIGN.md "Values"): what OPA's ast.Value String() writes, the form a template string
// interpolates a non-string value in, sprintf's %v prints and messages quote. A string is Go-quoted (strconv.Quote),
// a number is its text, an array `[1, "a"]`, an object `{"a": 1}`, a set `{1, 2}` and the empty set `set()`, elements
// and keys in compare() order and separated by ", ".

import { InternalError } from './errors.js';
import { RegoNumber } from './number.js';
import { KEYWORDS } from './syntax.js';
import { RegoObject, RegoSet } from './value.js';

const SHORT_ESCAPES = { 7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r', 34: '\\"', 92: '\\\\' };
const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;

const hex = (n, width) => n.toString(16).padStart(width, '0');

function quoteRune(ch) {
  const cp = ch.codePointAt(0);
  if (SHORT_ESCAPES[cp] !== undefined) return SHORT_ESCAPES[cp];
  if (cp === 0x20 || (cp > 0x20 && cp < 0x7f)) return ch;
  if (cp < 0x80) return `\\x${hex(cp, 2)}`;
  if (cp >= 0xd800 && cp <= 0xdfff) return '\ufffd';
  if (PRINTABLE.test(ch)) return ch;
  return cp > 0xffff ? `\\U${hex(cp, 8)}` : `\\u${hex(cp, 4)}`;
}

/**
 * `s` in double quotes as Go's strconv.Quote writes it: \a \b \t \n \v \f \r \" \\, other ASCII controls as \xNN,
 * a printable character (a letter, mark, number, punctuation or symbol, or the ASCII space) as itself, any other as
 * \uNNNN or \UNNNNNNNN. A lone surrogate (which no value read by core/json.js holds) is written as U+FFFD.
 */
export function quote(s) {
  let out = '"';
  for (const ch of s) out += quoteRune(ch);
  return `${out}"`;
}

// The stack machine's sequence step: `items` between the brackets, separated by ", ", pushed so
// they pop in written order.
function pushTextSeq(stack, items, close, open) {
  stack.push(close);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    stack.push({ v: items[i] });
    if (i > 0) stack.push(', ');
  }
  stack.push(open);
}

function pushTextObject(stack, obj) {
  const entries = obj.entries();
  stack.push('}');
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    stack.push({ v: entries[i][1] });
    stack.push(': ');
    stack.push({ v: entries[i][0] });
    if (i > 0) stack.push(', ');
  }
  stack.push('{');
}

// The text built with an explicit stack rather than by recursion, so a value nested thousands of
// levels deep does not run out of call stack. Generation stops once `cap` runes have been
// produced (the caller slices and marks the truncation), so a capped text of a huge value is
// cheap as well as safe.
function writeText(root, cap) {
  const parts = [];
  let runes = 0;
  const emit = (s) => {
    parts.push(s);
    runes += [...s].length;
  };
  const stack = [{ v: root }];
  while (stack.length > 0) {
    if (runes > cap) break;
    const item = stack.pop();
    if (typeof item === 'string') {
      emit(item);
      continue;
    }
    const v = item.v;
    if (v === null) emit('null');
    else if (v === true) emit('true');
    else if (v === false) emit('false');
    else if (typeof v === 'string') emit(quote(v));
    else if (v instanceof RegoNumber) emit(v.text);
    else if (Array.isArray(v)) pushTextSeq(stack, v, ']', '[');
    else if (v instanceof RegoObject) pushTextObject(stack, v);
    else if (v instanceof RegoSet) {
      if (v.size === 0) emit('set()');
      else pushTextSeq(stack, v.values(), '}', '{');
    } else {
      throw new InternalError(`not a Rego value: ${String(v)}`);
    }
  }
  return { text: parts.join(''), runes };
}

/** The Rego text of `v`. */
export function textOf(v) {
  return writeText(v, Infinity).text;
}

/** The Rego text of `v`, cut to `cap` runes with an ellipsis when longer, as OPA's error messages quote a value. */
export function textOfCapped(v, cap) {
  const { text, runes } = writeText(v, cap);
  if (runes <= cap) return text;
  return `${[...text].slice(0, cap).join('')}...`;
}

const IDENT_SEG = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const KEYWORD_SET = new Set(KEYWORDS);

/**
 * The text of a data path as OPA's ast.Ref String() writes it: a string segment that is a plain
 * identifier and not a keyword is dotted, every other segment is bracketed with its value text.
 */
export function refPathText(path) {
  return `data${path.map((seg) => (typeof seg === 'string' && IDENT_SEG.test(seg) && !KEYWORD_SET.has(seg) ? `.${seg}` : `[${textOf(seg)}]`)).join('')}`;
}
