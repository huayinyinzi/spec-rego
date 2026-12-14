// AST helpers for L033-recursion: module order, rule-head paths, data-ref extraction with the
// variable context (bound names, constant assignments, origins) OPA's may-be explanation needs.
// Imports only core; never imports another compile stage.

import { refPathText, textOf } from '../../core/text.js';
import { compareStrings, isNumber, keyOf } from '../../core/value.js';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Modules in OPA file-name order (module-0.rego, module-1.rego, module-10.rego, ...). */
export function orderModules(modules) {
  return modules
    .map((module, i) => ({ module, file: `module-${i}.rego` }))
    .sort((a, b) => compareStrings(a.file, b.file))
    .map((entry) => entry.module);
}

/** The tree key of a segment value: numbers by exact text, others by canonical value key. */
export function segKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

/** The scalar prefix of a rule head ref's path (stops at the first variable segment). */
export function groundPrefix(ref) {
  const out = [];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar') break;
    out.push(seg.value);
  }
  return out;
}

/** Display name of a rule set: its dotted path, plus `[x]` when a head segment is a variable. */
export function vertexName(path, rules) {
  let name = refPathText(path);
  for (const rule of rules) {
    const seg = rule.ref.path.find((s) => s.kind === 'Var');
    if (seg !== undefined) {
      name += `[${varDisplay(seg)}]`;
      break;
    }
  }
  return name;
}

/** The source name of a variable node (locals may have renamed it). */
export function varDisplay(node) {
  if (node.sourceName !== undefined) return node.sourceName;
  if (node.text !== undefined && IDENT.test(node.text)) return node.text;
  return node.name;
}

/** The Rego text of a segment value in an explanation binding. */
export function segValueText(v) {
  return isNumber(v) ? v.text : JSON.stringify(v);
}

/** Render a data ref as OPA writes it in explanations, e.g. `data.p[x]`, `data[input.k].b`. */
export function renderDataRef(ref) {
  let out = 'data';
  for (const seg of ref.path) {
    if (seg.kind === 'Scalar' && typeof seg.value === 'string' && IDENT.test(seg.value)) {
      out += `.${seg.value}`;
    } else if (seg.kind === 'Scalar') {
      out += `[${textOf(seg.value)}]`;
    } else if (seg.kind === 'Var') {
      out += `[${varDisplay(seg)}]`;
    } else {
      out += `[${seg.text ?? ''}]`;
    }
  }
  return out;
}

const PATTERN_KINDS = new Set(['Var', 'ArrayTerm', 'SetTerm', 'ObjectTerm']);

function patternVars(term, out) {
  // Object keys are not binding positions; walk values only there.
  if (term?.kind === 'ObjectTerm') {
    for (const [, v] of term.entries) patternVars(v, out);
    return;
  }
  walkAny(term, (node) => {
    if (node.kind === 'Var') out.push(node);
    else if (!PATTERN_KINDS.has(node.kind) && node !== term) return;
  });
}

function originOf(term) {
  if (term?.kind !== 'Ref' || term.head?.kind !== 'Var') return null;
  if (term.head.name !== 'input' && term.head.name !== 'data') return null;
  let out = term.head.name;
  for (const seg of term.path) {
    if (seg.kind === 'Scalar' && typeof seg.value === 'string' && IDENT.test(seg.value)) out += `.${seg.value}`;
    else if (seg.kind === 'Scalar') out += `[${textOf(seg.value)}]`;
    else return null;
  }
  return out;
}

function noteBinding(ctx, lhs, rhs, isAssign = true) {
  const vars = [];
  patternVars(lhs, vars);
  for (const v of vars) ctx.bound.add(v.name);
  if (lhs?.kind !== 'Var') return;
  if (isAssign && rhs?.kind === 'Scalar') ctx.consts.set(lhs.name, rhs.value);
  const origin = originOf(rhs);
  if (origin !== null) ctx.origins.set(lhs.name, `comes from ${origin}`);
}

function scanExprContext(lit, ctx) {
  const term = lit.term;
  if (term?.kind !== 'Call' || term.args.length !== 2) return;
  if (term.infix !== ':=' && term.infix !== '=' && term.target?.name !== 'assign') return;
  noteBinding(ctx, term.args[0], term.args[1], term.infix !== '=');
  if (term.infix === '=') noteBinding(ctx, term.args[1], term.args[0], false);
}

function bindPatternVars(lit, ctx) {
  const vars = [];
  if (lit.key) patternVars(lit.key, vars);
  patternVars(lit.value, vars);
  for (const v of vars) ctx.bound.add(v.name);
}

function scanSomeInContext(lit, ctx) {
  bindPatternVars(lit, ctx);
  const dom = lit.domain;
  if (lit.value?.kind === 'Var' && (dom?.kind === 'ArrayTerm' || dom?.kind === 'SetTerm')
      && dom.items.length === 1 && dom.items[0].kind === 'Scalar') {
    ctx.consts.set(lit.value.name, dom.items[0].value);
  }
}

function scanBodyContext(body, ctx) {
  for (const lit of body ?? []) {
    if (lit.kind === 'Expr' || lit.kind === 'Assign') scanExprContext(lit, ctx);
    else if (lit.kind === 'SomeIn') scanSomeInContext(lit, ctx);
    else if (lit.kind === 'Every') {
      bindPatternVars(lit, ctx);
      scanBodyContext(lit.body, ctx);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      scanBodyContext(lit.left, ctx);
      scanBodyContext(lit.right, ctx);
    }
  }
}

/**
 * The variable context of a rule: bound names, constant assignments, origins, argument names.
 * `else` branches share the head arguments; their bodies contribute bindings too.
 */
export function ruleContext(rule) {
  const ctx = { bound: new Set(), consts: new Map(), origins: new Map(), args: new Set() };
  const argVars = [];
  for (const arg of rule.args ?? []) patternVars(arg, argVars);
  for (const v of argVars) {
    ctx.bound.add(v.name);
    ctx.args.add(v.name);
  }
  let cur = rule;
  while (cur !== null && cur !== undefined) {
    scanBodyContext(cur.body, ctx);
    cur = cur.else;
  }
  return ctx;
}

function walkAny(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAny(item, visit);
    return;
  }
  visit(node);
  for (const val of Object.values(node)) walkAny(val, visit);
}

/** Visit every data ref a rule reads: head segments, key, value, body, else chain, with modifiers. */
export function visitRuleDataRefs(rule, onRef) {
  const visit = (node) => {
    if (node.kind === 'Ref' && node.head?.kind === 'Var' && node.head.name === 'data') onRef(node);
  };
  let cur = rule;
  while (cur !== null && cur !== undefined) {
    walkAny(cur.ref.path, visit);
    walkAny(cur.key, visit);
    walkAny(cur.value, visit);
    walkAny(cur.body, visit);
    cur = cur.else;
  }
}
