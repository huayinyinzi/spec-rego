// L035-type-check: The type checker: arguments against builtin declarations, rule and function result types,
// undefined functions, rego_type_error (DESIGN.md "Compile stages" and "Leaves").

import { RegoError } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import { sortModules } from './type-check/format.js';
import { runCheckFunctions } from './type-check/functions.js';
import { runCheckTypes } from './type-check/rules.js';

/** checkFunctions(program): the `functions` stage: every call of an undefined function reported. */
export function checkFunctions(program) {
  const ordered = sortModules(program.modules);
  const errors = runCheckFunctions(ordered, program.query);
  if (errors.length > 0) throw new RegoError(errors);
}

/** checkTypes(program): the `types` stage: every body and rule type-checked. */
export function checkTypes(program) {
  const ordered = sortModules(program.modules);
  const errors = runCheckTypes(ordered, program.tree, program.query);
  if (errors.length > 0) throw new RegoError(errors);
}

defineStage('functions', checkFunctions);
defineStage('types', checkTypes);
