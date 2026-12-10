// L001-api: The public API (DESIGN.md "The public API").

import './modules.js';
import { runQuery } from './api/query.js';
import { checkBaseConflicts } from './compiler/modules/base.js';
import { compileProgram } from './core/compile.js';
import { Context, Env } from './core/env.js';
import { CODES, regoError } from './core/errors.js';
import { parseJSON } from './core/json.js';
import { EMPTY_OBJECT, isObject } from './core/value.js';
import { parseModule, parseQuery } from './parser/parser.js';
import { resultSet } from './result.js';

export { RegoError } from './core/errors.js';

function parseData(data) {
  if (data === undefined) return EMPTY_OBJECT;
  const val = parseJSON(data);
  if (!isObject(val)) throw regoError(CODES.evalInternal, 'data document must be a JSON object');
  return val;
}

/** rego({modules, data, input, query, strict}): the canonical JSON text of the result set of `query`. */
export function rego({ modules = [], data, input, query, strict = false } = {}) {
  const parsedModules = modules.map((src, i) => parseModule(src, i));
  const parsedQuery = parseQuery(query);
  const program = compileProgram(parsedModules, parsedQuery);
  if (parsedQuery.length === 0) {
    throw regoError(CODES.compile, query === '' ? 'cannot evaluate empty query' : 'empty query cannot be compiled');
  }
  const baseData = parseData(data);
  checkBaseConflicts(parsedModules, baseData);
  const inputVal = input === undefined ? undefined : parseJSON(input);
  const ctx = new Context({ program, data: baseData, input: inputVal, strict: strict === true });
  const rows = runQuery(program.query, Env.of(ctx));
  return resultSet(rows);
}
