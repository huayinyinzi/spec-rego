// L006-result: Canonical JSON serialization of Rego values and result sets (DESIGN.md "What a case compares").

import { InternalError } from './core/errors.js';
import { RegoNumber } from './core/number.js';
import { RegoObject, RegoSet, compareStrings, isString } from './core/value.js';

function scalarJson(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value instanceof RegoNumber) return value.text;
  if (typeof value === 'string') return JSON.stringify(value);
  return null;
}

function pushSeq(stack, items) {
  stack.push(']');
  for (let i = items.length - 1; i >= 0; i -= 1) {
    stack.push({ v: items[i] });
    if (i > 0) stack.push(',');
  }
}

function pushObject(stack, obj) {
  // A non-string key is written as its JSON text (OPA's ast.JSON), so distinct keys can land on one
  // output key ({1: "a", "1": "b"}): entries arrive in compare() order and the later one stands,
  // as in OPA's own JSON object.
  const byOutKey = new Map();
  for (const [k, v] of obj.entries()) byOutKey.set(isString(k) ? k : jsonOf(k), v);
  const pairs = [...byOutKey.entries()];
  pairs.sort((a, b) => compareStrings(a[0], b[0]));
  stack.push('}');
  for (let i = pairs.length - 1; i >= 0; i -= 1) {
    stack.push({ v: pairs[i][1] }, `${JSON.stringify(pairs[i][0])}:`);
    if (i > 0) stack.push(',');
  }
}

/** jsonOf(value): the canonical JSON text of the Rego value `value`. */
export function jsonOf(value) {
  const fast = scalarJson(value);
  if (fast !== null) return fast;
  const parts = [];
  const stack = [{ v: value }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const v = item.v;
    const s = scalarJson(v);
    if (s !== null) {
      parts.push(s);
    } else if (Array.isArray(v)) {
      parts.push('[');
      pushSeq(stack, v);
    } else if (v instanceof RegoSet) {
      parts.push('[');
      pushSeq(stack, v.values());
    } else if (v instanceof RegoObject) {
      parts.push('{');
      pushObject(stack, v);
    } else {
      throw new InternalError(`cannot serialize value to JSON: ${String(v)}`);
    }
  }
  return parts.join('');
}

function formatBindings(bindings) {
  const names = Object.keys(bindings).sort(compareStrings);
  if (names.length === 0) return null;
  return `{${names.map((n) => `${JSON.stringify(n)}:${jsonOf(bindings[n])}`).join(',')}}`;
}

function formatRow(row) {
  const exprs = `[${row.expressions.map((e) => `{"text":${JSON.stringify(e.text)},"value":${jsonOf(e.value)}}`).join(',')}]`;
  const b = row.bindings ? formatBindings(row.bindings) : null;
  if (b !== null) return `{"bindings":${b},"expressions":${exprs}}`;
  return `{"expressions":${exprs}}`;
}

/** resultSet(rows): the canonical JSON text of the result set of `rows`, sorted by canonical row text. */
export function resultSet(rows) {
  if (rows.length === 0) return '[]';
  const texts = rows.map(formatRow).sort(compareStrings);
  return `[${texts.join(',')}]`;
}
