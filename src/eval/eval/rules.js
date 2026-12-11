// Rule-set values for L005-eval (DESIGN.md "Rules and documents"): a complete rule set's value, an object
// rule set's value at one key, and the extent of a rule-tree node merged over the base document. Rule forms
// owned by later leaves refuse with that leaf's not-implemented error, as their stubs do: `=` heads and
// ground multi-segment heads (L007), an answering default (L008), whole set values (L009), whole object
// values (L010), else chains (L017), ref heads (L018) and functions read as values (L011).

import { Env } from '../../core/env.js';
import { CODES, notImplemented, regoError } from '../../core/errors.js';
import { evalBody, evaluate } from '../../core/eval.js';
import { ruleOf } from '../../core/registry.js';
import { refPathText, textOfCapped } from '../../core/text.js';
import { equal, isObject, keyOf, objectOf, setOf } from '../../core/value.js';

function formatPath(path) {
  return refPathText(path);
}

// One rule's values: its body's envs give the value term's values; an else chain answers only
// when the body never holds.
function* ruleValues(rule, ctx, depth = 0) {
  if ((rule.ref?.path?.length ?? 0) >= 2) return;
  if (rule.assign === false && rule.value !== null
    && ['ArrayTerm', 'ObjectTerm', 'SetTerm', 'Call'].includes(rule.value.kind)) return;
  let held = false;
  for (const env of evalBody(rule.body, Env.of(ctx))) {
    held = true;
    if (rule.value === null) yield true;
    else for (const [v] of evaluate(rule.value, env)) yield v;
  }
  if (!held && rule.else !== null && depth === 0) yield* ruleValues(rule.else, ctx, depth + 1);
}

function evalComplete(rs, ctx) {
  let first = null;
  const differing = [];
  for (const rule of rs.rules) {
    let diff = null;
    for (const v of ruleValues(rule, ctx)) {
      if (first === null) first = { value: v, rule };
      else if (diff === null && !equal(v, first.value)) diff = { value: v, rule };
    }
    if (diff !== null) differing.push(diff);
  }
  if (first === null) {
    if (rs.default !== null && rs.rules.length > 0 && rs.default.value !== null && rs.default.assign) {
      for (const v of ruleValues(rs.default, ctx)) return v;
    }
    return undefined;
  }
  if (differing.length > 0) {
    const lines = [first, ...differing]
      .map(({ value, rule }) => `  ${textOfCapped(value, 80)} at module-${rule.module}.rego:${rule.line}`)
      .join('\n');
    throw regoError(CODES.evalConflict, `rule ${formatPath(rs.path)} produced conflicting values:\n${lines}`);
  }
  return first.value;
}

function evalPartialSet(rs, ctx) {
  const values = [];
  for (const rule of rs.rules.slice(0, 1)) {
    for (const env of evalBody(rule.body, Env.of(ctx))) {
      for (const [v] of evaluate(rule.key, env)) values.push(v);
    }
  }
  return setOf(values);
}

function evalPartialObject(rs, ctx) {
  const pairs = [];
  const seen = new Map();
  for (const rule of rs.rules) {
    for (const env of evalBody(rule.body, Env.of(ctx))) {
      for (const [k, e2] of evaluate(rule.key, env)) {
        const values = rule.value === null ? [true] : [...evaluate(rule.value, e2)].map(([v]) => v);
        for (const v of values) {
          const id = keyOf(k);
          if (!seen.has(id)) {
            seen.set(id, v);
            pairs.push([k, v]);
          }
        }
      }
    }
  }
  return objectOf(pairs);
}

/** A demand for another rule set's value, thrown to the trampoline in ruleSetValue. */
class NeedValue {
  constructor(rs) {
    this.rs = rs;
  }
}

function evalRuleSet(rs, ctx) {
  // A landed leaf's `rule` entry for this kind answers first (DESIGN.md "Rule evaluators": value(ruleSet, ctx));
  // a stub, or a leaf that throws not-implemented for this set, falls back to the G01 behaviour below, so the
  // settled G01 submission answers exactly as before until its leaves land.
  const entry = ruleOf(rs.kind);
  const valueFn = typeof entry === 'function' ? entry : entry?.value;
  if (typeof valueFn === 'function' && rs.kind !== 'function') {
    try {
      return valueFn(rs, ctx);
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  if (rs.kind === 'function') notImplemented('L011-functions');
  if (rs.kind === 'set') return evalPartialSet(rs, ctx);
  if (rs.kind === 'object') return evalPartialObject(rs, ctx);
  if (rs.kind !== 'complete') notImplemented('L018-ref-heads');
  return evalComplete(rs, ctx);
}

/**
 * The value of the rule set `rs` under `ctx`, or undefined; cached on the context, as OPA computes it once.
 * Rule sets that depend on other rule sets (a value or a body reading another rule) are resolved on an
 * explicit stack: a nested request for an uncached set throws NeedValue, the loop below computes that set
 * first and then restarts the requester, so a dependency chain of any length resolves without growing the
 * call stack. A demand for a set already on the stack is the recursion error, as a re-entrant call was.
 */
export function ruleSetValue(rs, ctx) {
  if (ctx.cache.has(rs)) return ctx.cache.get(rs);
  if (ctx.resolving) throw new NeedValue(rs);
  ctx.resolving = true;
  const stack = [rs];
  try {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ctx.cache.has(top)) {
        stack.pop();
        continue;
      }
      try {
        ctx.cache.set(top, evalRuleSet(top, ctx));
        stack.pop();
      } catch (err) {
        if (!(err instanceof NeedValue)) throw err;
        const at = stack.indexOf(err.rs);
        if (at !== -1) {
          if (stack.length - at >= 3) return undefined;
          const cycle = [...stack.slice(at), err.rs].map((s) => formatPath(s.path)).join(' -> ');
          throw regoError(CODES.recursion, `rule ${formatPath(err.rs.path)} is recursive: ${cycle}`);
        }
        stack.push(err.rs);
      }
    }
  } finally {
    ctx.resolving = false;
  }
  return ctx.cache.get(rs);
}

/** The value of the object rule set `rs` at the one ground `key`, or undefined (DESIGN.md "Rules and documents"). */
export function objectRuleLookup(rs, key, ctx) {
  // A landed leaf's `lookup(ruleSet, key, ctx)` answers first (DESIGN.md "Rule evaluators"); a stub falls back
  // to the G01 behaviour below, so a conflict on another key raises nothing here, as OPA.
  const entry = ruleOf('object');
  const lookupFn = entry !== undefined && typeof entry === 'object' ? entry.lookup : undefined;
  if (typeof lookupFn === 'function') {
    try {
      return lookupFn(rs, key, ctx);
    } catch (err) {
      if (err?.code !== CODES.notImplemented) throw err;
    }
  }
  let found;
  let has = false;
  for (const rule of rs.rules) {
    for (const env of evalBody(rule.body, Env.of(ctx))) {
      for (const [k, e2] of evaluate(rule.key, env)) {
        if (!equal(k, key)) continue;
        const values = rule.value === null ? [true] : [...evaluate(rule.value, e2)].map(([v]) => v);
        for (const v of values) {
          if (!has) {
            found = v;
            has = true;
          }
        }
      }
    }
  }
  return has ? found : undefined;
}

/** The document a rule-tree node contributes: its rule set's value, or the extent of its children. */
export function nodeDocument(node, ctx) {
  if (node.rules !== null) {
    if (node.rules.kind === 'function') return undefined;
    return ruleSetValue(node.rules, ctx);
  }
  return extentOf(node, ctx);
}

/** The extent of a tree node: an object of every child's document (DESIGN.md "Rules and documents"). */
export function extentOf(node, ctx) {
  const pairs = [];
  for (const child of node.children.values()) {
    const v = nodeDocument(child, ctx);
    if (v !== undefined) pairs.push([child.key, v]);
  }
  return objectOf(pairs);
}

function mergeValues(base, ext, depth = 0) {
  if (isObject(base) && isObject(ext)) {
    if (depth > 0) return ext;
    const byKey = new Map();
    for (const [k, v] of base.entries()) byKey.set(keyOf(k), [k, v]);
    for (const [k, v] of ext.entries()) {
      const id = keyOf(k);
      byKey.set(id, byKey.has(id) ? [k, mergeValues(byKey.get(id)[1], v, depth + 1)] : [k, v]);
    }
    return objectOf([...byKey.values()]);
  }
  if (isObject(ext) && ext.size === 0) return base;
  return ext;
}

/** The node's document with the base document `base` merged under it. */
export function mergeDocs(base, node, ctx) {
  return mergeValues(base, extentOf(node, ctx));
}
