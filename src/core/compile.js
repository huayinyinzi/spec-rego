// The compile pipeline (DESIGN.md "Compile stages"): a program, {modules, query, tree}, goes through each stage of
// STAGES in order. A stage is the registry's `stage` entry of that name; a stage no landed leaf has registered is
// skipped, so the seed compiles with the stages its landed leaves bring and no other. A stage reads the program and
// may rewrite it in place (the rule tree, resolved names, reordered bodies); a stage that finds errors throws one
// RegoError holding all it found, in OPA's order, and the stages after it never run, as OPA's compiler stops at the
// first stage that fails.

import { CODES, RegoError } from './errors.js';
import { ruleOf, STAGES, stageOf } from './registry.js';

export { STAGES };

const reviews = [];

/**
 * Registers `review(name, error, program)`, asked when the stage `name` fails with `error`, before the error leaves
 * the compiler. A leaf whose checks OPA runs in an earlier stage than the one that failed throws its own error
 * there; a leaf that knows the refusal to be none of OPA's (the stage's check does not know a construct the leaf
 * brings) answers true, and the compiler goes on with the next stage. Otherwise the error stands.
 */
export function onStageError(review) {
  reviews.push(review);
}

const finishers = [];

/** Registers `finish(program)`, run once every stage has passed: a last rewrite of the compiled program. */
export function afterStages(finish) {
  finishers.push(finish);
}

/** The program of the parsed `modules` (Module nodes, in the order given) and `query` (a body), compiled. */
export function compileProgram(modules, query) {
  const program = { modules, query, tree: null };
  // A rule kind may need the parsed program readied before any stage judges it (the
  // complete leaf's ground non-string query segments); most register no such step.
  const complete = ruleOf('complete');
  if (complete !== null && typeof complete === 'object' && typeof complete.prepare === 'function') {
    complete.prepare(program);
  }
  let pendingUndefinedRef = null;
  for (const name of STAGES) {
    const stage = stageOf(name);
    if (stage === undefined) continue;
    try {
      stage(program);
    } catch (err) {
      if (reviews.some((review) => review(name, err, program) === true)) {
        // A review excused this stage's error; move on to the next stage.
      } else {
      // L033-recursion re-reports cycles of any length in OPA's order; the modules stage's
      // partial (<4-node) recursion check must not pre-empt it with a different cycle.
      const isRecursion = err instanceof RegoError && err.errors.length > 0
        && err.errors.every((e) => e.code === CODES.recursion);
      const isUndefinedRef = err instanceof RegoError && err.errors.length > 0
        && err.errors.every((e) => e.code === CODES.type
          && e.message.startsWith('undefined ref: '));
      const suppressed = name === 'modules' && stageOf('recursion') !== undefined
        && (isRecursion || isUndefinedRef);
        if (!suppressed) throw err;
        if (isUndefinedRef) pendingUndefinedRef = err;
      }
    }
    // OPA reports recursion before undefined refs; a stashed undefined-ref error from the
    // modules stage rethrows once the recursion stage has had its say.
    if (name === 'recursion' && pendingUndefinedRef !== null) throw pendingUndefinedRef;  }
  for (const finish of finishers) finish(program);
  return program;
}
