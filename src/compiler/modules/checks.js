// Compile checks for L004-modules, run inside the modules stage after resolution (DESIGN.md "Compile stages"):
// shadowed rule names and rule recursion live here; the call and ref families live in calls.js. Each family
// is reported in OPA's order: modules in file-name order, then source order, the query last; the first
// failing family stops the compile.

import { CODES, RegoError } from '../../core/errors.js';
import { isNumber } from '../../core/value.js';
import { checkCalls, checkDeclarations } from './calls.js';
import { checkRefs } from './refs.js';
import {
  checkUnsafe, dotted, groundPrefix, nodeAt, patternVars, ruleSetsInOrder, segKey,
} from './safety.js';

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
  if (errors.length > 0) return;
  const visitBody = (body) => {
    for (const lit of body) {
      if (errors.length > 0) return;
      if (lit.kind === 'Expr' && lit.term.kind === 'Call' && lit.term.target?.name === 'assign') {
        const vars = [];
        patternVars(lit.term.args[0], vars);
        for (const name of vars) {
          if (name === 'input' || name === 'data') {
            errors.push({
              code: CODES.compile,
              message: `variables must not shadow ${name} (use a different variable name)`,
            });
            return;
          }
        }
      } else if (lit.kind === 'Every') visitBody(lit.body);
      else if (lit.kind === 'And' || lit.kind === 'Or') {
        visitBody(lit.left);
        visitBody(lit.right);
      }
    }
  };
  const visitRule = (rule) => {
    visitBody(rule.body);
    if (rule.else) visitRule(rule.else);
  };
  for (const mod of ordered) for (const rule of mod.rules) visitRule(rule);
}


// ---- conflicting rule kinds and defaults ----

function conflictPath(rs) {
  let text = dotted(rs.path);
  if (rs.kinds.has('object')) {
    for (const rule of rs.rules) {
      const seg = rule.ref.path.find((s) => s.kind === 'Var');
      if (seg !== undefined) {
        text += `[${seg.name}]`;
        break;
      }
    }
  }
  return text;
}

function checkConflicts(ordered, tree, errors) {
  for (const { node } of ruleSetsInOrder(ordered, tree)) {
    const rs = node.rules;
    if (rs.defaults.length > 1) {
      const at = rs.defaults.map((r) => `module-${r.module}.rego:${r.line}`).join(', ');
      errors.push({ code: CODES.type, message: `multiple default rules ${dotted(rs.path)} found at ${at}` });
      return;
    }
    const kinds = new Set(rs.kinds);
    if (rs.defaults.length === 1 && ![...kinds].every((k) => k === 'complete' || k === 'function')) {
      errors.push({ code: CODES.type, message: `conflicting rules ${conflictPath(rs)} found` });
      return;
    }
    if (kinds.size > 1) {
      errors.push({ code: CODES.type, message: `conflicting rules ${conflictPath(rs)} found` });
      return;
    }
  }
}

// ---- recursion ----

function segText(v) {
  return isNumber(v) ? v.text : JSON.stringify(v);
}

// The rule sets a data ref may read: every set at or under the ref's path, and the set the ref
// extends past. A variable segment matches any one segment and makes the edge a may-be edge,
// explained as OPA explains it.
function refEdges(ref, sets, out) {
  for (const s of sets) {
    const target = s.path;
    const n = Math.min(ref.path.length, target.length);
    let may = false;
    const bindings = [];
    let matches = true;
    for (let i = 0; i < n; i++) {
      const seg = ref.path[i];
      if (seg.kind === 'Scalar') {
        if (segKey(seg.value) !== segKey(target[i])) {
          matches = false;
          break;
        }
      } else {
        may = true;
        if (seg.kind === 'Var') bindings.push(`${seg.name} is ${segText(target[i])}`);
      }
    }
    if (!matches) continue;
    const explain = may && bindings.length > 0
      ? ` (${ref.text} refers to ${dotted(target)} if ${bindings.join(' and ')})`
      : '';
    const existing = out.find((e) => e.to === s.node);
    if (existing === undefined) out.push({ to: s.node, may, explain });
    else if (existing.may && !may) {
      existing.may = false;
      existing.explain = '';
    }
  }
}

function collectEdges(rule, sets, out) {
  walkRule(rule, (node) => {
    if (node.kind !== 'Ref' || node.head.kind !== 'Var' || node.head.name !== 'data') return;
    refEdges(node, sets, out);
  });
}

function findCycle(start, edgesOf) {
  const path = [start];
  const via = [];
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
        via.pop();
        onPath.delete(frame.node);
      }
      continue;
    }
    const edge = edges[frame.idx];
    frame.idx += 1;
    if (edge.to === start) return { cycle: [...path, start], edges: [...via, edge] };
    if (onPath.has(edge.to) || safe.has(edge.to)) continue;
    path.push(edge.to);
    via.push(edge);
    onPath.add(edge.to);
    frames.push({ node: edge.to, idx: 0 });
  }
  return null;
}

function checkRecursion(ordered, tree, errors) {
  const sets = ruleSetsInOrder(ordered, tree);
  const byNode = new Map(sets.map((s) => [s.node, s]));
  const edgesOf = new Map();
  for (const s of sets) {
    s.edges = [];
    edgesOf.set(s.node, s.edges);
  }
  for (const mod of ordered) {
    for (const rule of mod.rules) {
      const headPath = [rule.ref.head.name, ...groundPrefix(rule.ref)];
      const node = nodeAt(tree, [...mod.package.path.map((s) => s.value), ...headPath]);
      const set = node !== undefined ? byNode.get(node) : undefined;
      if (set === undefined) continue;
      collectEdges(rule, sets, set.edges);
    }
  }
  for (const s of sets) {
    const found = findCycle(s.node, edgesOf);
    if (found !== null) {
      const mayEdge = found.edges.find((e) => e.may);
      const kind = mayEdge !== undefined ? 'may be recursive' : 'is recursive';
      const explain = mayEdge !== undefined ? mayEdge.explain : '';
      errors.push({
        code: CODES.recursion,
        message: `rule ${dotted(s.path)} ${kind}: ${found.cycle.map((n) => dotted(byNode.get(n).path)).join(' -> ')}${explain}`,
      });
      return;
    }
  }
}


/** Run every check family in order; throw the first family's errors as one RegoError. */
export function runChecks(ordered, tree, query) {
  const families = [
    (errors) => checkShadow(ordered, errors),
    (errors) => checkConflicts(ordered, tree, errors),
    (errors) => checkDeclarations(ordered, query, errors),
    (errors) => checkCalls(ordered, tree, query, errors, 'targets'),
    (errors) => checkUnsafe(ordered, tree, query, errors),
    (errors) => checkRecursion(ordered, tree, errors),
    (errors) => checkCalls(ordered, tree, query, errors, 'kinds'),
    (errors) => checkRefs(ordered, tree, query, errors),
  ];
  for (const run of families) {
    const errors = [];
    run(errors);
    if (errors.length > 0) throw new RegoError(errors);
  }
}
