// L006-result: Canonical JSON serialization of Rego values and result sets (DESIGN.md "What a case compares").

import { InternalError } from './core/errors.js';
import { RegoNumber } from './core/number.js';
import { RegoObject, RegoSet, compareStrings, isString } from './core/value.js';

function objectToJson(obj) {
  const pairs = obj.entries().map(([k, v]) => [isString(k) ? k : jsonOf(k), v]);
  pairs.sort((a, b) => compareStrings(a[0], b[0]));
  return `{${pairs.map(([k, v]) => `${JSON.stringify(k)}:${jsonOf(v)}`).join(',')}}`;
}

/** jsonOf(value): the canonical JSON text of the Rego value `value`. */
export function jsonOf(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value instanceof RegoNumber) return value.text;
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jsonOf).join(',')}]`;
  if (value instanceof RegoSet) return `[${value.values().map(jsonOf).join(',')}]`;
  if (value instanceof RegoObject) return objectToJson(value);
  throw new InternalError(`cannot serialize value to JSON: ${String(value)}`);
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
