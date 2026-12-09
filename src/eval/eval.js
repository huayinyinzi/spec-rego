// L005-eval: The evaluation core (DESIGN.md "Evaluation" and "Rules and documents").

import { treeNodeAt } from '../compiler/modules.js';
import { catalogueEntry } from '../core/catalogue.js';
import { CODES, RegoError } from '../core/errors.js';
import { evaluate, match } from '../core/eval.js';
import { builtinOf, defineMatch, defineNode, ruleOf, specialOf } from '../core/registry.js';
import { equal, holds } from '../core/value.js';
import { dataAtGround, valueStep, walkData, walkWithStep } from './eval/lookup.js';

/** evalArgs(terms, env): every [values, env] of the argument terms, left to right. */
export function* evalArgs(terms, env, index = 0, acc = []) {
  if (index === terms.length) {
    yield [acc, env];
    return;
  }
  for (const [val, e] of evaluate(terms[index], env)) {
    yield* evalArgs(terms, e, index + 1, [...acc, val]);
  }
}

/** dataAt(path, env): the value at the ground `data` path `path` (keys), rules evaluated, or undefined. */
export function dataAt(path, env) {
  return dataAtGround(path, env);
}

function* evalScalar(node, env) {
  yield [node.value, env];
}

function* evalVar(node, env) {
  const val = env.lookup(node.name);
  if (val !== undefined) yield [val, env];
}

function* matchVar(term, value, env) {
  const bound = env.lookup(term.name);
  if (bound !== undefined) {
    if (equal(bound, value)) yield env;
  } else {
    yield env.bind(term.name, value);
  }
}

function* evalRef(node, env) {
  if (node.head.kind === 'Var') {
    const name = node.head.name;
    const local = env.lookup(name);
    if (local !== undefined) {
      yield* walkWithStep(local, node.path, 0, env, valueStep);
      return;
    }
    if (name === 'input') {
      yield* walkWithStep(env.ctx.input, node.path, 0, env, valueStep);
      return;
    }
    if (name === 'data') {
      yield* walkData(node.path, 0, env.ctx.program.tree, env.ctx.data, env);
      return;
    }
    return;
  }
  for (const [val, e] of evaluate(node.head, env)) {
    yield* walkWithStep(val, node.path, 0, e, valueStep);
  }
}

function isBuiltinEvalError(err) {
  return err instanceof RegoError && (err.code === CODES.evalType || err.code === CODES.evalBuiltin);
}

function* emitResult(res, outputTerm, env) {
  if (res === undefined) return;
  if (outputTerm === null) {
    yield [res, env];
    return;
  }
  for (const e2 of match(outputTerm, res, env)) yield [true, e2];
}

function* evalBuiltinCall(node, name, env) {
  const special = specialOf(name);
  if (special !== undefined) {
    for (const e of special(node, env)) yield [true, e];
    return;
  }
  const entry = catalogueEntry(name);
  const impl = builtinOf(name);
  if (entry === undefined || impl === undefined) return;
  const hasOut = node.args.length === entry.arity + 1;
  if (node.args.length !== entry.arity && !hasOut) return;
  const inputTerms = hasOut ? node.args.slice(0, entry.arity) : node.args;
  const outputTerm = hasOut ? node.args[entry.arity] : null;
  for (const [vals, e] of evalArgs(inputTerms, env)) {
    const bctx = { name, ctx: e.ctx };
    try {
      if (impl.fn !== undefined) {
        const res = impl.fn(vals, bctx);
        yield* emitResult(res, outputTerm, e);
      } else {
        for (const res of impl.relation(vals, bctx)) {
          yield* emitResult(res, outputTerm, e);
        }
      }
    } catch (err) {
      if (isBuiltinEvalError(err)) {
        e.ctx.builtinErrors.push(err);
        if (e.ctx.strict) throw err;
      } else {
        throw err;
      }
    }
  }
}

function* evalFunctionCall(node, path, env) {
  const treeNode = treeNodeAt(env.ctx.program.tree, path);
  const ruleSet = treeNode?.rules;
  if (!ruleSet) return;
  const arity = ruleSet.rules[0]?.args?.length ?? ruleSet.default?.args?.length ?? 0;
  const hasOut = node.args.length === arity + 1;
  if (node.args.length !== arity && !hasOut) return;
  const inputTerms = hasOut ? node.args.slice(0, arity) : node.args;
  const outputTerm = hasOut ? node.args[arity] : null;
  const fnRule = ruleOf('function');
  for (const [vals, e] of evalArgs(inputTerms, env)) {
    const results = typeof fnRule === 'function' ? fnRule(ruleSet, vals, e) : fnRule.call(ruleSet, vals, e);
    for (const res of results) {
      yield* emitResult(res, outputTerm, e);
    }
  }
}

function* evalCall(node, env) {
  if (node.target === null) return;
  if (node.target.kind === 'builtin') {
    yield* evalBuiltinCall(node, node.target.name, env);
  } else if (node.target.kind === 'function') {
    yield* evalFunctionCall(node, node.target.path, env);
  }
}

function* evalExpr(node, env) {
  if (node.term.kind === 'Call' && node.term.target?.kind === 'builtin') {
    const special = specialOf(node.term.target.name);
    if (special !== undefined) {
      yield* special(node.term, env);
      return;
    }
  }
  for (const [val, e] of evaluate(node.term, env)) {
    if (holds(val)) yield e;
  }
}

defineNode('Scalar', evalScalar);
defineNode('Var', evalVar);
defineNode('Ref', evalRef);
defineNode('Call', evalCall);
defineNode('Expr', evalExpr);
defineMatch('Var', matchVar);
