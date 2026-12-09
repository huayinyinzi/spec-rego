// Rule-set values for L005-eval (DESIGN.md "Rules and documents"): a complete rule set's value, an object
// rule set's value at one key, and the extent of a rule-tree node merged over the base document. Rule forms
// owned by later leaves refuse with that leaf's not-implemented error, as their stubs do: `=` heads and
// ground multi-segment heads (L007), an answering default (L008), whole set values (L009), whole object
// values (L010), else chains (L017), ref heads (L018) and functions read as values (L011).

import { Env } from '../../core/env.js';
import { CODES, notImplemented, regoError } from '../../core/errors.js';
import { evalBody, evaluate } from '../../core/eval.js';
import { textOfCapped } from '../../core/text.js';
import { equal, isNumber, isObject, keyOf, objectOf } from '../../core/value.js';

const REFUSAL = { set: 'L009-partial-set', object: 'L010-partial-object', ref: 'L018-ref-heads' };

function formatPath(path) {
  return `data${path.map((seg) => `.${isNumber(seg) ? seg.text : String(seg)}`).join('')}`;
}

function refuseCompleteForm(rule) {
  if (rule.else !== null) notImplemented('L017-else');
  if (rule.ref.path.length > 0) notImplemented('L007-complete');
  if (rule.value !== null && !rule.assign) notImplemented('L007-complete');
}

function evalComplete(rs, ctx) {
  let first = null;
  const differing = [];
  for (const rule of rs.rules) {
    let diff = null;
    for (const env of evalBody(rule.body, Env.of(ctx))) {
      const values = rule.value === null ? [true] : [...evaluate(rule.value, env)].map(([v]) => v);
      for (const v of values) {
        if (first === null) first = { value: v, rule };
        else if (diff === null && !equal(v, first.value)) diff = { value: v, rule };
      }
    }
    if (diff !== null) differing.push(diff);
  }
  if (first === null) {
    if (rs.default !== null) notImplemented('L008-default');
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

/** The value of the rule set `rs` under `ctx`, or undefined; cached on the context, as OPA computes it once. */
export function ruleSetValue(rs, ctx) {
  if (ctx.cache.has(rs)) return ctx.cache.get(rs);
  let value;
  if (rs.kind === 'function') {
    notImplemented('L011-functions');
  } else if (rs.kind !== 'complete') {
    notImplemented(REFUSAL[rs.kind] ?? 'L007-complete');
  } else {
    for (const rule of rs.rules) refuseCompleteForm(rule);
    const active = (ctx.activeRules ??= new Set());
    if (active.has(rs)) throw regoError(CODES.recursion, `rule ${formatPath(rs.path)} is recursive`);
    active.add(rs);
    try {
      value = evalComplete(rs, ctx);
    } finally {
      active.delete(rs);
    }
  }
  ctx.cache.set(rs, value);
  return value;
}

/** The value of the object rule set `rs` at the one ground `key`, or undefined (DESIGN.md "Rules and documents"). */
export function objectRuleLookup(rs, key, ctx) {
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
          } else if (!equal(v, found)) {
            throw regoError(CODES.evalConflict, 'object keys must be unique');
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

function mergeValues(base, ext) {
  if (isObject(base) && isObject(ext)) {
    const byKey = new Map();
    for (const [k, v] of base.entries()) byKey.set(keyOf(k), [k, v]);
    for (const [k, v] of ext.entries()) {
      const id = keyOf(k);
      byKey.set(id, byKey.has(id) ? [k, mergeValues(byKey.get(id)[1], v)] : [k, v]);
    }
    return objectOf([...byKey.values()]);
  }
  return ext;
}

/** The node's document with the base document `base` merged under it. */
export function mergeDocs(base, node, ctx) {
  return mergeValues(base, extentOf(node, ctx));
}
