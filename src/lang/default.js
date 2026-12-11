// L008-default: `default` rules and functions: the value when every definition is undefined.

import { treeNodeAt } from '../compiler/modules.js';
import { Env } from '../core/env.js';
import { CODES, regoError } from '../core/errors.js';
import { evaluate, first, match } from '../core/eval.js';
import { defineRule, wrapNodeOuter, wrapStage } from '../core/registry.js';

const TRUE_TERM = Object.freeze({ kind: 'Scalar', value: true, text: 'true' });
const FALSE_LIT = Object.freeze({
  kind: 'Expr',
  text: 'false',
  term: Object.freeze({ kind: 'Scalar', value: false, text: 'false' }),
  negated: false,
  with: Object.freeze([]),
});

function isGroundLiteral(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.kind === 'Scalar') return true;
  if (node.kind === 'ArrayTerm' || node.kind === 'SetTerm') {
    return node.items.every(isGroundLiteral);
  }
  if (node.kind === 'ObjectTerm') {
    return node.entries.every(([k, v]) => isGroundLiteral(k) && isGroundLiteral(v));
  }
  return false;
}

function validateDefaultRule(rule) {
  if (rule.args !== null && rule.args.some((arg) => arg.kind !== 'Var')) {
    throw regoError(CODES.parse, 'illegal default rule (function arguments must be variables)');
  }
  if (rule.args !== null) {
    const seen = new Set();
    for (const arg of rule.args) {
      if (arg.name !== '_' && seen.has(arg.name)) {
        throw regoError(CODES.parse, `illegal default rule (arguments cannot be repeated ${arg.name})`);
      }
      seen.add(arg.name);
    }
  }
  if (rule.value !== null && !isGroundLiteral(rule.value)) {
    throw regoError(CODES.parse, 'illegal default rule (value must be a ground literal)');
  }
}

function makeSyntheticComplete(rule) {
  return {
    kind: 'complete',
    text: rule.text,
    default: false,
    ref: rule.ref,
    args: null,
    key: null,
    value: rule.value ?? TRUE_TERM,
    assign: true,
    body: [FALSE_LIT],
    else: null,
    module: rule.module,
    line: rule.line,
  };
}

function normalizeTreeDefaults(node) {
  const rs = node?.rules;
  if (rs?.defaults?.length > 1) rs.default = null;
  if (rs?.default !== null && rs?.default !== undefined) {
    const def = rs.default;
    if (def.value === null) def.value = TRUE_TERM;
    def.assign = true;
    if (rs.kind === 'complete' && def.ref.path.length > 0) {
      def.ref = { ...def.ref, path: [] };
    }
  }
  for (const child of node.children.values()) normalizeTreeDefaults(child);
}

function compileDefaults(program, prev) {
  const added = [];
  for (const mod of program.modules) {
    const origLen = mod.rules.length;
    for (let i = 0; i < origLen; i += 1) {
      const rule = mod.rules[i];
      if (!rule.default) continue;
      validateDefaultRule(rule);
      if (rule.kind === 'complete') mod.rules.push(makeSyntheticComplete(rule));
    }
    if (mod.rules.length > origLen) added.push([mod, origLen]);
  }
  try {
    prev(program);
  } finally {
    for (const [mod, origLen] of added) mod.rules.length = origLen;
    if (program.tree !== null && program.tree !== undefined) normalizeTreeDefaults(program.tree);
  }
}

function evalDefaultValue(rs, ctx) {
  const rule = rs?.default;
  if (rule === null || rule === undefined) return undefined;
  if (rule.value === null) return true;
  const pair = first(rule.value, Env.of(ctx));
  return pair === undefined ? undefined : pair[0];
}

evalDefaultValue.value = evalDefaultValue;

function* evalInputArgs(terms, env, index, acc) {
  if (index === terms.length) {
    yield [acc, env];
    return;
  }
  for (const [val, nextEnv] of evaluate(terms[index], env)) {
    yield* evalInputArgs(terms, nextEnv, index + 1, [...acc, val]);
  }
}

function* emitCallResult(value, outputTerm, env) {
  if (value === undefined) return;
  if (outputTerm === null) {
    yield [value, env];
    return;
  }
  for (const matchedEnv of match(outputTerm, value, env)) yield [true, matchedEnv];
}

function buildProbeCall(node, vals, env) {
  let callEnv = env;
  const argVars = [];
  for (let i = 0; i < vals.length; i += 1) {
    const name = `$__def_arg_${i}`;
    callEnv = callEnv.bind(name, vals[i]);
    argVars.push({ kind: 'Var', name, text: name });
    }
  return [{ ...node, args: argVars }, callEnv];
}

function* evalTupleWithDefault(inner, node, rs, vals, outputTerm, env) {
  let defined = false;
  if (rs.rules.length > 0) {
    const [probeCall, callEnv] = buildProbeCall(node, vals, env);
    for (const [res] of inner(probeCall, callEnv)) {
      defined = true;
      yield* emitCallResult(res, outputTerm, env);
    }
  }
  if (!defined) {
    yield* emitCallResult(evalDefaultValue(rs, env.ctx), outputTerm, env);
  }
}

function wrapFunctionCall(inner) {
  return function* evalCallWithDefault(node, env) {
    if (node.target?.kind !== 'function') {
      yield* inner(node, env);
      return;
    }
    const rs = treeNodeAt(env.ctx.program.tree, node.target.path)?.rules;
    if (!rs?.default) {
      yield* inner(node, env);
      return;
    }
    const arity = rs.rules[0]?.args?.length ?? rs.default.args?.length ?? 0;
    const extra = node.args.length - arity;
    if (extra !== 0 && extra !== 1) return;
    const inputTerms = node.args.slice(0, arity);
    const outputTerm = extra === 1 ? node.args[arity] : null;
    for (const [vals, nextEnv] of evalInputArgs(inputTerms, env, 0, [])) {
      yield* evalTupleWithDefault(inner, node, rs, vals, outputTerm, nextEnv);
    }
  };
}

defineRule('default', evalDefaultValue);
wrapStage('modules', compileDefaults);
wrapNodeOuter('Call', wrapFunctionCall);
