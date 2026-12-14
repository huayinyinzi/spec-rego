// L033-recursion: the `recursion` compile stage — OPA v1.23.0 rule-graph recursion detection.
// Vertices are rule sets (tree nodes) in module/source order; an edge runs from a rule set to
// every set a data ref in its rules may read. The first vertex on a cycle reports it, as OPA
// does: `is recursive` for a static cycle, `may be recursive` with an explanation when a
// dynamic segment bound elsewhere must take a particular value for the cycle to close.

import { CODES, regoError } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import {
  groundPrefix, orderModules, renderDataRef, ruleContext, segKey, segValueText,
  varDisplay, vertexName, visitRuleDataRefs,
} from './recursion/walk.js';

function nodeAt(tree, path) {
  let node = tree;
  for (const seg of path) {
    if (node === undefined || node === null) return undefined;
    node = node.children.get(segKey(seg));
  }
  return node;
}

function collectVertices(ordered, tree) {
  const vertices = [];
  const byNode = new Map();
  const seen = ordered.flatMap((mod) => mod.rules.map((rule) => {
    const pkg = mod.package.path.map((s) => s.value);
    return nodeAt(tree, [...pkg, rule.ref.head.name, ...groundPrefix(rule.ref)]);
  }));
  for (const node of seen) {
    if (!node?.rules || byNode.has(node)) continue;
    const vertex = { node, path: node.path, name: '', rules: [], edges: [], edgeByDest: new Map() };
    byNode.set(node, vertex);
    vertices.push(vertex);
  }
  for (const v of vertices) {
    v.rules = [...(v.node.rules.rules ?? []), ...(v.node.rules.defaults ?? [])];
    v.name = vertexName(v.path, v.rules);
  }
  return { vertices, byNode };
}

function segMatch(seg, targetSeg, ctx, bindings) {
  if (seg.kind === 'Scalar') return segKey(seg.value) === segKey(targetSeg) ? 'static' : null;
  if (seg.kind === 'Var' && ctx.consts.has(seg.name)) {
    return segKey(ctx.consts.get(seg.name)) === segKey(targetSeg) ? 'static' : null;
  }
  if (seg.kind === 'Var' && !ctx.bound.has(seg.name)) return 'free';
  bindings.push({ seg, targetSeg });
  return 'may';
}

// Match a data ref against a vertex path: the vertex at or under the ref, or the vertex the
// ref extends past. Returns null, or {kind: 'static'|'free'|'may', bindings}.
function matchRef(ref, vertex, ctx) {
  const target = vertex.path;
  const n = Math.min(ref.path.length, target.length);
  const bindings = [];
  let kind = 'static';
  for (let i = 0; i < n; i += 1) {
    const m = segMatch(ref.path[i], target[i], ctx, bindings);
    if (m === null) return null;
    if (m === 'may') kind = 'may';
    else if (m === 'free' && kind === 'static') kind = 'free';
  }
  return { kind, bindings };
}

function explain(ref, dest, bindings, ctx, srcName) {
  const parts = bindings.map(({ seg, targetSeg }) => {
    const label = seg.kind === 'Var' ? varDisplay(seg) : (seg.text ?? '');
    let part = `${label} is ${segValueText(targetSeg)}`;
    if (seg.kind === 'Var' && ctx.args.has(seg.name)) {
      part += ` (${label} is an argument of ${srcName})`;
    } else if (seg.kind === 'Var' && ctx.origins.has(seg.name)) {
      part += ` (${label} ${ctx.origins.get(seg.name)})`;
    }
    return part;
  });
  return ` (${renderDataRef(ref)} refers to ${dest.name} if ${parts.join(' and ')})`;
}

function recordEdge(src, dest, ref, matched, ctx) {
  const existing = src.edgeByDest.get(dest);
  if (existing !== undefined) {
    if (existing.kind === 'may' && matched.kind !== 'may') {
      existing.kind = matched.kind;
      existing.note = '';
    }
    return;
  }
  const note = matched.kind === 'may' ? explain(ref, dest, matched.bindings, ctx, src.name) : '';
  const edge = { dest, kind: matched.kind, note };
  src.edgeByDest.set(dest, edge);
  src.edges.push(edge);
}

function linkGraph(vertices, byNode, ordered, tree) {
  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      const headPath = [rule.ref.head.name, ...groundPrefix(rule.ref)];
      const src = byNode.get(nodeAt(tree, [...pkgPath, ...headPath]));
      if (src === undefined) continue;
      const ctx = ruleContext(rule);
      visitRuleDataRefs(rule, (ref) => {
        for (const dest of vertices) {
          const matched = matchRef(ref, dest, ctx);
          if (matched !== null) recordEdge(src, dest, ref, matched, ctx);
        }
      });
    }
  }
}

function findCycle(start) {
  const path = [start];
  const via = [];
  const onPath = new Set([start]);
  const safe = new Set();
  const frames = [{ v: start, idx: 0 }];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (frame.idx >= frame.v.edges.length) {
      frames.pop();
      safe.add(frame.v);
      if (frame.v !== start) {
        path.pop();
        via.pop();
        onPath.delete(frame.v);
      }
      continue;
    }
    const edge = frame.v.edges[frame.idx];
    frame.idx += 1;
    if (edge.dest === start) return { cycle: [...path, start], edges: [...via, edge] };
    if (onPath.has(edge.dest) || safe.has(edge.dest)) continue;
    path.push(edge.dest);
    via.push(edge);
    onPath.add(edge.dest);
    frames.push({ v: edge.dest, idx: 0 });
  }
  return null;
}

/** checkRecursion(program): the `recursion` stage: the first rule-graph cycle rejects. */
export function checkRecursion(program) {
  if (program.tree === null || program.tree === undefined) return;
  const ordered = orderModules(program.modules);
  const { vertices, byNode } = collectVertices(ordered, program.tree);
  linkGraph(vertices, byNode, ordered, program.tree);
  for (const v of vertices) {
    const found = findCycle(v);
    if (found === null) continue;
    const mayEdge = found.edges.find((e) => e.kind === 'may');
    const verb = mayEdge !== undefined ? 'may be recursive' : 'is recursive';
    const note = mayEdge !== undefined ? mayEdge.note : '';
    const trail = found.cycle.map((n) => n.name).join(' -> ');
    throw regoError(CODES.recursion, `rule ${v.name} ${verb}: ${trail}${note}`);
  }
}

defineStage('recursion', checkRecursion);
