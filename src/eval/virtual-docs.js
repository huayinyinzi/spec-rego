// L019-virtual-docs: Virtual documents: a ref that stops above rules (a package as an object),
// variables in refs over the rule tree, and dynamic dispatch (DESIGN.md "Rules and documents").

import { writtenKey } from '../compiler/modules.js';
import { intercept } from '../core/eval.js';
import { chainNode, defineHook } from '../core/registry.js';
import { isDirectRefActive, nodeExtentValue } from './virtual-docs/extent.js';
import { walkDataRef } from './virtual-docs/walk.js';

let baseRef = null;

function extentHook(node, ctx) {
  return nodeExtentValue(node, ctx, baseRef);
}

function isGroundPath(path) {
  for (const seg of path) {
    if (seg.kind !== 'Scalar') return false;
  }
  return true;
}

defineHook('extent', extentHook);

chainNode('Ref', (prev) => {
  baseRef = prev;
  return function* evalVirtualRef(node, env) {
    if (node.head.kind !== 'Var' || node.head.name !== 'data' || env.lookup('data') !== undefined
      || env.ctx.overrides?.withData !== undefined) {
      yield* prev(node, env);
      return;
    }
    if (isGroundPath(node.path)) {
      const pathKey = node.path.map((s) => writtenKey(s.value)).join('/');
      if (isDirectRefActive(pathKey)) {
        yield* prev(node, env);
        return;
      }
    }
    yield* walkDataRef(node.path, 0, env.ctx.program.tree, env.ctx.data, env, prev);
  };
});

// Later leaves intercept Ref evaluation in front of the node evaluator and some never call next, so the
// variable-segment walk registers at the very front; ground refs fall through to the usual chain.
intercept('node', 'Ref', (node, env, next) => {
  if (node.head.kind !== 'Var' || node.head.name !== 'data' || env.lookup('data') !== undefined
    || env.ctx.overrides?.withData !== undefined) return next();
  if (isGroundPath(node.path)) return next();
  return walkDataRef(node.path, 0, env.ctx.program.tree, env.ctx.data, env, baseRef);
}, true);
