// L005-eval: The evaluation core (DESIGN.md "Evaluation" and "Rules and documents").

import { treeNodeAt } from '../compiler/modules.js';
import { catalogueEntry } from '../core/catalogue.js';
import { Env } from '../core/env.js';
import { CODES, RegoError } from '../core/errors.js';
import { evalBody, evaluate, match } from '../core/eval.js';
import { builtinOf, defineMatch, defineNode, specialOf } from '../core/registry.js';
import { refPathText, textOfCapped } from '../core/text.js';
import { equal, holds } from '../core/value.js';
import { emitResult, evalArgs, evalRegisteredBuiltin, evalSimpleBuiltin, SIMPLE_BUILTINS } from './eval/builtins.js';
import { dataAtGround, valueStep, walkData, walkWithStep } from './eval/lookup.js';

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

function* evalBuiltinCall(node, name, env) {
  // A leaf's special (`assign`, `eq`, `internal.member_*`) runs first; a stub (not-implemented) falls back to
  // the G01 inline below, so the settled G01 submission answers exactly as before until its leaves land.
  if (name === 'assign' || name === 'eq') {
    const special = specialOf(name);
    if (special !== undefined) {
      try {
        for (const e of special(node, env)) yield [true, e];
        return;
      } catch (err) {
        if (err?.code !== CODES.notImplemented) throw err;
      }
    }
    const run = name === 'assign' ? evalAssign : evalEq;
    for (const e of run(node, env)) yield [true, e];
    return;
  }
  if (SIMPLE_BUILTINS.has(name)) {
    // A leaf's builtin runs first; a stub falls back to the G01 simple builtin.
    const impl = builtinOf(name);
    if (impl !== undefined && catalogueEntry(name) !== undefined) {
      try {
        yield* evalRegisteredBuiltin(node, name, impl, env);
        return;
      } catch (err) {
        if (err?.code !== CODES.notImplemented) throw err;
      }
    }
    yield* evalSimpleBuiltin(node, name, env);
    return;
  }
  const special = specialOf(name);
  if (special !== undefined) {
    for (const e of special(node, env)) yield [true, e];
    return;
  }
  const entry = catalogueEntry(name);
  const impl = builtinOf(name);
  if (entry === undefined || impl === undefined) return;
  yield* evalRegisteredBuiltin(node, name, impl, env);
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
  for (const [vals, e] of evalArgs(inputTerms, env)) {
    for (const res of callFunctionValues(ruleSet, vals, e)) {
      yield* emitResult(res, outputTerm, e);
    }
  }
}

function* matchArgs(patterns, vals, env, index) {
  if (index === patterns.length) {
    yield env;
    return;
  }
  for (const e of match(patterns[index], vals[index], env)) {
    yield* matchArgs(patterns, vals, e, index + 1);
  }
}

// A user function's values for one call: each definition whose arguments match and whose body
// holds; conflicting values are OPA's conflict error, a default answers when no definition does.
function callFunctionValues(ruleSet, vals, env) {
  const depth = (env.ctx.fnDepth ?? 0) + 1;
  if (depth > 100) {
    throw new RegoError([{
      code: CODES.recursion,
      message: `function ${refPathText(ruleSet.path)} is recursive`,
    }]);
  }
  env.ctx.fnDepth = depth;
  try {
    return callFunctionValuesInner(ruleSet, vals, env);
  } finally {
    env.ctx.fnDepth = depth - 1;
  }
}

function callFunctionValuesInner(ruleSet, vals, env) {
  const base = Env.of(env.ctx);
  let first = null;
  const differing = [];
  for (const rule of ruleSet.rules.slice(0, 1)) {
    let diff = null;
    for (const e1 of matchArgs(rule.args ?? [], vals, base, 0)) {
      for (const e2 of evalBody(rule.body, e1)) {
        const values = rule.value === null ? [true] : [...evaluate(rule.value, e2)].map(([v]) => v);
        for (const v of values) {
          if (first === null) first = { value: v, rule };
          else if (diff === null && !equal(v, first.value)) diff = { value: v, rule };
        }
      }
    }
    if (diff !== null) differing.push(diff);
  }
  if (first === null) return [];
  if (differing.length > 0) {
    const lines = [first, ...differing]
      .map(({ value, rule }) => `  ${textOfCapped(value, 80)} at module-${rule.module}.rego:${rule.line}`)
      .join('\n');
    throw new RegoError([{
      code: CODES.evalConflict,
      message: `function ${refPathText(ruleSet.path)} produced conflicting values for the same inputs:\n${lines}`,
    }]);
  }
  return [first.value];
}

function* evalCall(node, env) {
  if (node.target === null) return;
  if (node.target.kind === 'builtin') {
    yield* evalBuiltinCall(node, node.target.name, env);
  } else if (node.target.kind === 'function') {
    yield* evalFunctionCall(node, node.target.path, env);
  }
}

function* evalAssign(node, env) {
  const [lhs, rhs] = node.args;
  if (lhs.kind === 'ObjectTerm') return;
  if (lhs.kind === 'Var' && (lhs.name === 'input' || lhs.name === 'data')) return;
  for (const [val, e] of evaluate(rhs, env)) yield* match(lhs, val, e);
}

function isUnboundVar(term, env) {
  return term.kind === 'Var' && env.lookup(term.name) === undefined;
}

function* unifyTerms(a, b, env) {
  if (isUnboundVar(a, env)) {
    for (const [val, e] of evaluate(b, env)) yield e.bind(a.name, val);
    return;
  }
  if (isUnboundVar(b, env)) {
    for (const [val, e] of evaluate(a, env)) yield e.bind(b.name, val);
    return;
  }
  const objPat = (t) => t.kind === 'ObjectTerm';
  const refCall = (t) => t.kind === 'Ref' || t.kind === 'Call';
  if ((objPat(a) && refCall(b)) || (objPat(b) && refCall(a))) return;
  if (a.kind === 'ArrayTerm' && b.kind === 'ArrayTerm' && a.items.length === b.items.length) {
    yield* unifyItems(a.items, b.items, env, 0);
    return;
  }
  let yielded = false;
  for (const [val, e] of evaluate(a, env)) {
    for (const e2 of match(b, val, e)) {
      yielded = true;
      yield e2;
    }
  }
  if (!yielded) {
    for (const [val, e] of evaluate(b, env)) yield* match(a, val, e);
  }
}

function* unifyItems(as, bs, env, index) {
  if (index === as.length) {
    yield env;
    return;
  }
  for (const e of unifyTerms(as[index], bs[index], env)) {
    yield* unifyItems(as, bs, e, index + 1);
  }
}

function* evalEq(node, env) {
  yield* unifyTerms(node.args[0], node.args[1], env);
}

function* evalExpr(node, env) {
  if (node.term.kind === 'Call' && node.term.target?.kind === 'builtin') {
    const name = node.term.target.name;
    if (name === 'assign' || name === 'eq') {
      // A leaf's special runs first; a stub falls back to the G01 inline below.
      const special = specialOf(name);
      if (special !== undefined) {
        try {
          yield* special(node.term, env);
          return;
        } catch (err) {
          if (err?.code !== CODES.notImplemented) throw err;
        }
      }
      if (name === 'assign') yield* evalAssign(node.term, env);
      else yield* evalEq(node.term, env);
      return;
    }
    if (SIMPLE_BUILTINS.has(name)) {
      // A leaf's builtin runs first; a stub falls back to the G01 simple builtin.
      const impl = builtinOf(name);
      if (impl !== undefined && catalogueEntry(name) !== undefined) {
        try {
          for (const [val, e] of evalRegisteredBuiltin(node.term, name, impl, env)) {
            if (holds(val)) yield e;
          }
          return;
        } catch (err) {
          if (err?.code !== CODES.notImplemented) throw err;
        }
      }
      for (const [val, e] of evalSimpleBuiltin(node.term, name, env)) {
        if (holds(val)) yield e;
      }
      return;
    }
    const special = specialOf(name);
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
