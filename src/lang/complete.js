// L007-complete: Complete rules: `p := v`, `p = v`, `p if {…}`, `p := v if …`, ground multi-key heads, several
// definitions, the conflict error (DESIGN.md "Rules and documents").

import { Env } from '../core/env.js';
import { CODES, regoError } from '../core/errors.js';
import { evalBody, evaluate } from '../core/eval.js';
import { defineRule, ruleOf } from '../core/registry.js';
import { refPathText, textOfCapped } from '../core/text.js';
import { compare, equal } from '../core/value.js';

function* evalSingleRule(rule, ctx) {
  let matched = false;
  for (const env of evalBody(rule.body, Env.of(ctx))) {
    matched = true;
    if (rule.value === null) {
      yield true;
    } else {
      for (const [val] of evaluate(rule.value, env)) yield val;
    }
  }
  if (!matched && rule.else !== null) {
    const elseEval = ruleOf('else');
    if (typeof elseEval?.values === 'function') {
      yield* elseEval.values(rule.else, Env.of(ctx));
    }
  }
}

function formatConflict(path, entries) {
  const details = entries
    .map(({ value, rule }) => `  ${textOfCapped(value, 80)} at module-${rule.module}.rego:${rule.line}`)
    .join('\n');
  return `rule ${refPathText(path)} produced conflicting values:\n${details}`;
}

function evalCompleteRuleSet(ruleSet, ctx) {
  if (ctx.cache.has(ruleSet)) return ctx.cache.get(ruleSet);
  let primary = null;
  const conflicts = [];
  for (const rule of ruleSet.rules) {
    let mismatch = null;
    for (const val of evalSingleRule(rule, ctx)) {
      if (primary === null) primary = { value: val, rule };
      else if (mismatch === null && !equal(val, primary.value)) mismatch = { value: val, rule };
    }
    if (mismatch !== null) conflicts.push(mismatch);
  }
  if (primary === null) {
    const def = ruleSet.default !== null ? ruleOf('default')?.value?.(ruleSet, ctx) : undefined;
    ctx.cache.set(ruleSet, def);
    return def;
  }
  if (conflicts.length > 0) {
    throw regoError(CODES.evalConflict, formatConflict(ruleSet.path, [primary, ...conflicts]));
  }
  ctx.cache.set(ruleSet, primary.value);
  return primary.value;
}

function collectCompleteDescendants(node, out) {
  for (const child of node.children.values()) {
    if (child.rules?.kind === 'complete' && child.rules.rules.length > 0) {
      // OPA lists each conflicting rule path once (first definition) and does
      // not descend past a listed path.
      out.push({ path: child.rules.path, rule: child.rules.rules[0] });
    } else {
      collectCompleteDescendants(child, out);
    }
  }
}

function comparePaths(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const c = compare(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

function checkCompleteConflicts(tree) {
  const visit = (node) => {
    if (node.rules?.kind === 'complete' && node.rules.rules.length > 0 && node.children.size > 0) {
      const descendants = [];
      collectCompleteDescendants(node, descendants);
      if (descendants.length > 0) {
        const lines = descendants
          .sort((x, y) => comparePaths(x.path, y.path))
          .map(({ path, rule }) => `  rule ${refPathText(path)} at module-${rule.module}.rego:${rule.line}`)
          .join('\n');
        throw regoError(CODES.type, `rule ${refPathText(node.rules.path)} conflicts with:\n${lines}`);
      }
    }
    for (const child of node.children.values()) visit(child);
  };
  visit(tree);
}

// Normalizes complete rule sets in the compiled rule tree so L005's rule-set evaluator
// evaluates ground multi-segment heads and `=` heads with any value term, while leaving
// `program.modules` (read by base-document conflict checks) and `ruleSet.default` untouched.
function normalizeCompleteRuleSet(ruleSet) {
  if (ruleSet.kind !== 'complete') return;
  ruleSet.rules = ruleSet.rules.map((rule) => ({
    ...rule,
    ref: { ...rule.ref, path: [] },
    assign: true,
  }));
}

defineRule('complete', {
  value: evalCompleteRuleSet,
  normalize: normalizeCompleteRuleSet,
  checkConflicts: checkCompleteConflicts,
});
