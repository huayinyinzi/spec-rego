// JSON text to a Rego value, exactly (DESIGN.md "Values"): how `data` and `input` are read, and what json.unmarshal
// and its kin build on. A number keeps its text (OPA reads JSON with UseNumber), an object becomes a RegoObject (of a
// repeated key the last value stands, as Go's decoder keeps it), and a \u escape of a lone surrogate reads as U+FFFD,
// as Go's decoder reads it. Text that is not one JSON value, whitespace around it allowed, throws a JsonSyntaxError
// with the offset of the first character that does not fit; its message is never one of OPA's, so a builtin that
// reports a bad text writes OPA's own.

import { RegoNumber } from './number.js';
import { arrayOf, objectOf } from './value.js';

/** A text that is not JSON: `offset` is the index of the first character that does not fit. */
export class JsonSyntaxError extends Error {
  constructor(offset, what) {
    super(`spec-rego: invalid JSON at offset ${offset}: ${what}`);
    this.name = 'JsonSyntaxError';
    this.offset = offset;
  }
}

const WS = /[ \t\n\r]*/y;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const LITERALS = [['true', true], ['false', false], ['null', null]];

class Reader {
  constructor(text) {
    this.text = text;
    this.i = 0;
  }

  fail(what) {
    throw new JsonSyntaxError(this.i, what);
  }

  skip() {
    WS.lastIndex = this.i;
    WS.exec(this.text);
    this.i = WS.lastIndex;
  }

  eat(ch) {
    this.skip();
    if (this.text[this.i] !== ch) return false;
    this.i++;
    return true;
  }

  scalar() {
    const ch = this.text[this.i];
    if (ch === '"') return this.string();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.number();
    for (const [word, v] of LITERALS) {
      if (this.text.startsWith(word, this.i)) {
        this.i += word.length;
        return v;
      }
    }
    return this.fail('a value');
  }

  readObjectKey(frame) {
    this.skip();
    if (this.text[this.i] !== '"') this.fail('a key');
    frame.key = this.string();
    if (!this.eat(':')) this.fail("':'");
  }

  closeContainers(stack, initial) {
    let val = initial;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.kind === 'a') {
        top.items.push(val);
        if (this.eat(',')) return null;
        if (!this.eat(']')) this.fail("',' or ']'");
        val = arrayOf(top.items);
      } else {
        top.pairs.push([top.key, val]);
        if (this.eat(',')) {
          this.readObjectKey(top);
          return null;
        }
        if (!this.eat('}')) this.fail("',' or '}'");
        val = objectOf(top.pairs);
      }
      stack.pop();
    }
    return val;
  }

  value() {
    const stack = [];
    for (;;) {
      this.skip();
      const ch = this.text[this.i];
      let val;
      if (ch === '[') {
        this.i += 1;
        if (!this.eat(']')) {
          stack.push({ kind: 'a', items: [] });
          continue;
        }
        val = arrayOf([]);
      } else if (ch === '{') {
        this.i += 1;
        if (!this.eat('}')) {
          const frame = { kind: 'o', pairs: [], key: '' };
          this.readObjectKey(frame);
          stack.push(frame);
          continue;
        }
        val = objectOf([]);
      } else {
        val = this.scalar();
      }
      if (stack.length === 0) return val;
      const done = this.closeContainers(stack, val);
      if (done !== null) return done;
    }
  }

  number() {
    NUMBER.lastIndex = this.i;
    const m = NUMBER.exec(this.text);
    if (m === null) this.fail('a number');
    this.i = NUMBER.lastIndex;
    return new RegoNumber(m[0]);
  }

  escape() {
    const ch = this.text[this.i++];
    if (ESCAPES[ch] !== undefined) return ESCAPES[ch];
    if (ch !== 'u') {
      this.i--;
      return this.fail('an escape');
    }
    const digits = this.text.slice(this.i, this.i + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(digits)) this.fail('four hex digits');
    this.i += 4;
    return String.fromCharCode(parseInt(digits, 16));
  }

  string() {
    this.i++;
    let out = '';
    let start = this.i;
    for (;;) {
      const c = this.text.charCodeAt(this.i);
      if (c === 0x22) break;
      if (Number.isNaN(c) || c < 0x20) this.fail('a string character');
      if (c !== 0x5c) {
        this.i++;
        continue;
      }
      out += this.text.slice(start, this.i);
      this.i++;
      out += this.escape();
      start = this.i;
    }
    out += this.text.slice(start, this.i);
    this.i++;
    return out.toWellFormed();
  }
}

/** The Rego value of the JSON text `text`. */
export function parseJSON(text) {
  const r = new Reader(text);
  const v = r.value();
  r.skip();
  if (r.i !== text.length) r.fail('the end of the text');
  return v;
}
