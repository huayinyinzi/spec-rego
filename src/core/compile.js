// The compile pipeline (DESIGN.md "Compile stages"): a program, {modules, query, tree}, goes through each stage of
// STAGES in order. A stage is the registry's `stage` entry of that name; a stage no landed leaf has registered is
// skipped, so the seed compiles with the stages its landed leaves bring and no other. A stage reads the program and
// may rewrite it in place (the rule tree, resolved names, reordered bodies); a stage that finds errors throws one
// RegoError holding all it found, in OPA's order, and the stages after it never run, as OPA's compiler stops at the
// first stage that fails.

import { CODES, RegoError } from './errors.js';
import { STAGES, ruleOf, stageOf } from './registry.js';
import { textOf } from './text.js';
import { isNumber, keyOf } from './value.js';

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

const PLAIN_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNDEF_REF_PREFIX = 'undefined ref: ';

function treeKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

function allScalarComplete(rs) {
  return rs.kind === 'complete' && rs.rules.every((r) => r.value === null || r.value.kind === 'Scalar');
}

function collectPackageNodes(modules, tree) {
  const pkgs = new Set([tree]);
  for (const mod of modules) {
    let cur = tree;
    for (const seg of mod.package.path) {
      cur = cur?.children.get(treeKey(seg.value));
      if (cur === undefined) break;
      pkgs.add(cur);
    }
  }
  return pkgs;
}

function hasCompleteDescendant(node) {
  const stack = [...node.children.values()];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur.rules?.kind === 'complete') return true;
    for (const child of cur.children.values()) stack.push(child);
  }
  return false;
}

function isNonStringVirtualStep(cur, seg, pkgNodes) {
  return typeof seg.value !== 'string'
    && cur.rules === null
    && cur.children.size > 0
    && !pkgNodes.has(cur)
    && hasCompleteDescendant(cur);
}

function queryRefMatchesVirtual(ref, tree, pkgNodes) {
  if (ref.head?.kind !== 'Var' || ref.head.name !== 'data') return false;
  let cur = tree;
  let suppressed = false;
  for (let i = 0; i < ref.path.length; i += 1) {
    const seg = ref.path[i];
    if (seg.kind !== 'Scalar') return suppressed && !(cur.rules !== null && allScalarComplete(cur.rules));
    if (isNonStringVirtualStep(cur, seg, pkgNodes)) suppressed = true;
    const child = cur.children.get(treeKey(seg.value));
    if (child === undefined) return suppressed;
    if (child.rules !== null) {
      if (child.rules.kind === 'function') return false;
      if (i < ref.path.length - 1 && allScalarComplete(child.rules)) return false;
      return suppressed;
    }
    cur = child;
  }
  return suppressed;
}

function collectQueryRefs(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectQueryRefs(item, out);
    return;
  }
  if (node.kind === 'Ref') out.push(node);
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectQueryRefs(val, out);
  }
}

function formatQueryRef(ref) {
  let out = 'data';
  for (const seg of ref.path) {
    if (seg.kind === 'Scalar' && typeof seg.value === 'string' && PLAIN_IDENT.test(seg.value)) {
      out += `.${seg.value}`;
    } else if (seg.kind === 'Scalar') {
      out += `[${textOf(seg.value)}]`;
    } else if (seg.kind === 'Var') {
      out += `[${seg.name}]`;
    } else {
      out += `[${seg.text ?? ''}]`;
    }
  }
  return out;
}

function isUndefinedRefError(err) {
  return err instanceof RegoError
    && err.errors.length > 0
    && err.errors.every((e) => e.code === CODES.type && e.message.startsWith(UNDEF_REF_PREFIX));
}

function isFalsePositiveUndefinedRef(err, program) {
  if (program.tree === null || !isUndefinedRefError(err)) return false;
  const pkgNodes = collectPackageNodes(program.modules, program.tree);
  const queryRefs = [];
  collectQueryRefs(program.query, queryRefs);
  return err.errors.every((e) => {
    const target = e.message.slice(UNDEF_REF_PREFIX.length);
    return queryRefs.some((r) => r.head?.kind === 'Var' && r.head.name === 'data'
      && formatQueryRef(r) === target
      && queryRefMatchesVirtual(r, program.tree, pkgNodes));
  });
}

function checkRuleTreeConflicts(tree) {
  if (tree === null) return;
  const complete = ruleOf('complete');
  if (typeof complete?.checkConflicts === 'function') complete.checkConflicts(tree);
}

function normalizeRuleTree(tree) {
  if (tree === null) return;
  const stack = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.rules !== null) {
      const handler = ruleOf(node.rules.kind);
      if (typeof handler?.normalize === 'function') handler.normalize(node.rules);
    }
    for (const child of node.children.values()) stack.push(child);
  }
}

/** The program of the parsed `modules` (Module nodes, in the order given) and `query` (a body), compiled. */
export function compileProgram(modules, query) {
  const program = { modules, query, tree: null };
  for (const name of STAGES) {
    const stage = stageOf(name);
    if (stage === undefined) continue;
    try {
      stage(program);
    } catch (err) {
      if (name === 'modules' && isUndefinedRefError(err)) {
        checkRuleTreeConflicts(program.tree);
        if (isFalsePositiveUndefinedRef(err, program)) continue;
      }
      if (!reviews.some((review) => review(name, err, program) === true)) throw err;
    }
  }
  checkRuleTreeConflicts(program.tree);
  normalizeRuleTree(program.tree);
  for (const finish of finishers) finish(program);
  return program;
}
