// Builtin declaration parser for L035-type-check: parses catalogueEntry(name).declText
// (DESIGN.md "The catalogue") into lattice types, cached per declaration string.

import { catalogueEntry } from '../../core/catalogue.js';
import { keyOf } from '../../core/value.js';
import {
  ANY, ANY_ARRAY, ANY_OBJECT, ANY_SET, BOOLEAN, NULL, NUMBER, STRING,
  arrayOfType, funcOfType, objectOfType, setOfType, unionTypes,
} from './lattice.js';

const cache = new Map();

function skip(p) {
  while (p.pos < p.text.length && /\s/.test(p.text[p.pos])) p.pos += 1;
}

function peek(p) {
  skip(p);
  return p.text[p.pos] ?? '';
}

function eat(p, ch) {
  skip(p);
  if (p.text.startsWith(ch, p.pos)) {
    p.pos += ch.length;
    return true;
  }
  return false;
}

function readIdent(p) {
  skip(p);
  const start = p.pos;
  while (p.pos < p.text.length && /[a-zA-Z0-9_]/.test(p.text[p.pos])) p.pos += 1;
  return p.text.slice(start, p.pos);
}

function readString(p) {
  skip(p);
  const start = p.pos;
  p.pos += 1;
  while (p.pos < p.text.length) {
    const ch = p.text[p.pos];
    p.pos += 1;
    if (ch === '\\') p.pos += 1;
    else if (ch === '"') break;
  }
  return JSON.parse(p.text.slice(start, p.pos));
}

function parseList(p, close) {
  const items = [];
  if (eat(p, close)) return items;
  for (;;) {
    items.push(parseType(p));
    if (eat(p, close) || !eat(p, ',')) return items;
  }
}

function parseObject(p) {
  const staticMap = new Map();
  if (eat(p, '{') && !eat(p, '}')) {
    for (;;) {
      const k = readString(p);
      eat(p, ':');
      staticMap.set(keyOf(k), { key: k, type: parseType(p) });
      if (eat(p, '}') || !eat(p, ',')) break;
    }
  }
  let dynamic = null;
  if (eat(p, '[')) {
    const kt = parseType(p);
    eat(p, ':');
    const vt = parseType(p);
    eat(p, ']');
    dynamic = { key: kt, value: vt };
  }
  if (staticMap.size === 0 && dynamic === null) return ANY_OBJECT;
  return objectOfType(staticMap, dynamic);
}

function parseNamedType(p, word) {
  if (word === 'null') return NULL;
  if (word === 'boolean') return BOOLEAN;
  if (word === 'number') return NUMBER;
  if (word === 'string') return STRING;
  if (word === 'any') {
    if (!eat(p, '<')) return ANY;
    let acc = null;
    for (const m of parseList(p, '>')) acc = unionTypes(acc, m);
    return acc ?? ANY;
  }
  if (word === 'array') {
    if (!eat(p, '[')) return ANY_ARRAY;
    const elem = parseType(p);
    eat(p, ']');
    return arrayOfType(null, elem);
  }
  if (word === 'set') {
    if (!eat(p, '[')) return ANY_SET;
    const elem = parseType(p);
    eat(p, ']');
    return setOfType(elem);
  }
  if (word === 'object') return parseObject(p);
  return ANY;
}

function parseType(p) {
  const ch = peek(p);
  if (ch === '[') {
    p.pos += 1;
    return arrayOfType(parseList(p, ']'), null);
  }
  if (ch === '(') {
    p.pos += 1;
    const args = parseList(p, ')');
    eat(p, '=>');
    return funcOfType(args, parseType(p));
  }
  return parseNamedType(p, readIdent(p));
}

/** Parse a declaration string `(T1, T2) => R` into a lattice function type. */
export function parseDeclText(declText) {
  let hit = cache.get(declText);
  if (hit !== undefined) return hit;
  const parsed = parseType({ text: declText, pos: 0 });
  hit = parsed.kind === 'function' ? parsed : funcOfType([], parsed);
  cache.set(declText, hit);
  return hit;
}

/** Return the lattice function type for a catalogued builtin `name`, or null. */
export function builtinDeclType(name) {
  const entry = catalogueEntry(name);
  if (entry === undefined) return null;
  if (typeof entry.declText === 'string') return parseDeclText(entry.declText);
  return funcOfType(Array(entry.arity).fill(ANY), ANY);
}
