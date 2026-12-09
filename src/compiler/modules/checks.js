// Compile checks for L004-modules, run inside the modules stage after resolution (DESIGN.md "Compile stages"):
// shadowed rule names and rule recursion live here; the call and ref families live in calls.js. Each family
// is reported in OPA's order: modules in file-name order, then source order, the query last; the first
// failing family stops the compile.

import { CODES, RegoError } from '../../core/errors.js';
import { refPathText } from '../../core/text.js';
import { isNumber, keyOf } from '../../core/value.js';
import { checkCalls, checkRefs } from './calls.js';

function segKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

function nodeAt(tree, path) {
  let node = tree;
  for (const seg of path) {
    if (node === undefined) return undefined;
    node = node.children.get(segKey(seg));
  }
  return node;
}

function dotted(path) {
  return refPathText(path);
}

function walkTerm(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  switch (node.kind) {
    case 'Ref':
      walkTerm(node.head, visit);
      for (const s of node.path) walkTerm(s, visit);
      break;
    case 'Call':
      walkTerm(node.fn, visit);
      for (const a of node.args) walkTerm(a, visit);
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      for (const item of node.items) walkTerm(item, visit);
      break;
    case 'ObjectTerm':
      for (const [k, v] of node.entries) {
        walkTerm(k, visit);
        walkTerm(v, visit);
      }
      break;
    case 'ArrayCompr':
    case 'SetCompr':
      walkTerm(node.term, visit);
      walkBody(node.body, visit);
      break;
    case 'ObjectCompr':
      walkTerm(node.key, visit);
      walkTerm(node.value, visit);
      walkBody(node.body, visit);
      break;
    case 'Template':
      for (const part of node.parts) if (typeof part !== 'string') walkTerm(part, visit);
      break;
    default:
      break;
  }
}

function walkLiteral(lit, visit) {
  switch (lit.kind) {
    case 'Expr':
      walkTerm(lit.term, visit);
      break;
    case 'SomeIn':
      if (lit.key) walkTerm(lit.key, visit);
      walkTerm(lit.value, visit);
      walkTerm(lit.domain, visit);
      break;
    case 'Every':
      if (lit.key) walkTerm(lit.key, visit);
      walkTerm(lit.value, visit);
      walkTerm(lit.domain, visit);
      walkBody(lit.body, visit);
      break;
    case 'And':
    case 'Or':
      walkBody(lit.left, visit);
      walkBody(lit.right, visit);
      break;
    default:
      break;
  }
  for (const m of lit.with ?? []) walkTerm(m.value, visit);
}

function walkBody(body, visit) {
  for (const lit of body) walkLiteral(lit, visit);
}

function walkRule(rule, visit) {
  for (const s of rule.ref.path) walkTerm(s, visit);
  if (rule.key) walkTerm(rule.key, visit);
  if (rule.value) walkTerm(rule.value, visit);
  walkBody(rule.body, visit);
  if (rule.else) walkRule(rule.else, visit);
}

// ---- shadowed rule names ----

function checkShadow(ordered, errors) {
  for (const mod of ordered) {
    for (const rule of mod.rules) {
      const name = rule.ref.head.name;
      if (name === 'input' || name === 'data') {
        errors.push({ code: CODES.compile, message: `rules must not shadow ${name} (use a different rule name)` });
      }
    }
  }
}

// ---- recursion ----

function groundPrefix(ref) {
  const out = [];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar') break;
    out.push(seg.value);
  }
  return out;
}

function ruleSetsInOrder(ordered, tree) {
  const sets = [];
  const seen = new Set();
  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      const headPath = [rule.ref.head.name, ...groundPrefix(rule.ref)];
      const node = nodeAt(tree, [...pkgPath, ...headPath]);
      if (node?.rules && !seen.has(node)) {
        seen.add(node);
        sets.push({ node, path: node.path, edges: [] });
      }
    }
  }
  return sets;
}

function collectEdges(rule, tree, nodeOf, out) {
  walkRule(rule, (node) => {
    if (node.kind !== 'Ref' || node.head.kind !== 'Var' || node.head.name !== 'data') return;
    const prefix = groundPrefix(node);
    for (let len = prefix.length; len > 0; len--) {
      const target = nodeOf(tree, prefix.slice(0, len));
      if (target !== undefined) {
        if (!out.includes(target)) out.push(target);
        return;
      }
    }
  });
}

function findCycle(start, edgesOf) {
  const path = [start];
  const onPath = new Set([start]);
  const safe = new Set();
  const frames = [{ node: start, idx: 0 }];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    const edges = edgesOf.get(frame.node) ?? [];
    if (frame.idx >= edges.length) {
      frames.pop();
      safe.add(frame.node);
      if (frame.node !== start) {
        path.pop();
        onPath.delete(frame.node);
      }
      continue;
    }
    const target = edges[frame.idx];
    frame.idx += 1;
    if (target === start) return [...path, start];
    if (onPath.has(target) || safe.has(target)) continue;
    path.push(target);
    onPath.add(target);
    frames.push({ node: target, idx: 0 });
  }
  return null;
}

function checkRecursion(ordered, tree, errors) {
  const sets = ruleSetsInOrder(ordered, tree);
  const byNode = new Map(sets.map((s) => [s.node, s]));
  const edgesOf = new Map();
  for (const mod of ordered) {
    for (const rule of mod.rules) {
      const headPath = [rule.ref.head.name, ...groundPrefix(rule.ref)];
      const node = nodeAt(tree, [...mod.package.path.map((s) => s.value), ...headPath]);
      const set = node !== undefined ? byNode.get(node) : undefined;
      if (set === undefined) continue;
      const targets = [];
      collectEdges(rule, tree, nodeAt, targets);
      for (const t of targets) {
        const targetSet = byNode.get(t);
        if (targetSet !== undefined && !set.edges.includes(targetSet.node)) set.edges.push(targetSet.node);
      }
    }
  }
  for (const s of sets) edgesOf.set(s.node, s.edges);
  for (const s of sets) {
    const cycle = findCycle(s.node, edgesOf);
    if (cycle !== null) {
      const startPath = byNode.get(s.node).path;
      errors.push({
        code: CODES.recursion,
        message: `rule ${dotted(startPath)} is recursive: ${cycle.map((n) => dotted(byNode.get(n).path)).join(' -> ')}`,
      });
      return;
    }
  }
}


/** Run every check family in order; throw the first family's errors as one RegoError. */
export function runChecks(ordered, tree, query) {
  const families = [
    (errors) => checkShadow(ordered, errors),
    (errors) => checkRecursion(ordered, tree, errors),
    (errors) => checkCalls(ordered, tree, query, errors),
    (errors) => checkRefs(ordered, tree, query, errors),
  ];
  for (const run of families) {
    const errors = [];
    run(errors);
    if (errors.length > 0) throw new RegoError(errors);
  }
}
