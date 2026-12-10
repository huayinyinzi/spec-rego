// AST resolution for L004-modules: package rule references and Call targets.

import { catalogueEntry } from '../../core/catalogue.js';
import { isString } from '../../core/value.js';

export function collectBoundNames(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.kind === 'Var') {
    out.add(node.name);
  } else if (node.kind === 'ArrayTerm' || node.kind === 'SetTerm') {
    for (const item of node.items) collectBoundNames(item, out);
  } else if (node.kind === 'ObjectTerm') {
    for (const [, v] of node.entries) collectBoundNames(v, out);
  }
}

export function collectBodyLocals(body, out) {
  for (const lit of body) {
    if (lit.kind === 'Expr' && lit.term.kind === 'Call' && lit.term.infix === ':=') {
      collectBoundNames(lit.term.args[0], out);
    } else if (lit.kind === 'Some') {
      for (const v of lit.vars) out.add(v.name);
    } else if (lit.kind === 'SomeIn' || lit.kind === 'Every') {
      if (lit.key) collectBoundNames(lit.key, out);
      collectBoundNames(lit.value, out);
    }
  }
}

export function dottedNameOf(ref) {
  if (ref.kind !== 'Ref' || ref.head.kind !== 'Var') return null;
  const parts = [ref.head.name];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar' || !isString(seg.value)) return null;
    parts.push(seg.value);
  }
  return parts.join('.');
}

function resolveCallTarget(fn, tree, lookupNode) {
  if (fn.kind === 'Ref' && fn.head.kind === 'Var' && fn.head.name === 'data') {
    if (fn.path.every((s) => s.kind === 'Scalar')) {
      const path = fn.path.map((s) => s.value);
      const node = lookupNode(tree, path);
      if (node?.rules?.kind === 'function') return { kind: 'function', path };
    }
  }
  const name = dottedNameOf(fn);
  if (name !== null && catalogueEntry(name) !== undefined) {
    return { kind: 'builtin', name };
  }
  return null;
}

function makePkgRef(pkgScalars, name, extraPath, text) {
  return {
    kind: 'Ref',
    text,
    head: { kind: 'Var', name: 'data', text: 'data' },
    path: [...pkgScalars, { kind: 'Scalar', value: name, text: name }, ...extraPath],
  };
}

function aliasRef(alias, extraPath, text) {
  return {
    kind: 'Ref',
    text,
    head: { kind: 'Var', name: alias.ref.head.name, text: alias.ref.head.name },
    path: [...alias.ref.path, ...extraPath],
  };
}

function resolveRef(node, ctx) {
  const path = node.path.map((s) => resolveTerm(s, ctx));
  if (node.head.kind === 'Var' && !ctx.locals.has(node.head.name)) {
    const alias = ctx.aliases?.get(node.head.name);
    if (alias !== undefined) return aliasRef(alias, path, node.text);
    if (ctx.pkgRules.has(node.head.name)) {
      return makePkgRef(ctx.pkgScalars, node.head.name, path, node.text);
    }
  }
  return { ...node, head: resolveTerm(node.head, ctx), path };
}

function resolveCall(node, ctx) {
  const fn = resolveRef(node.fn, ctx);
  const args = node.args.map((a) => resolveTerm(a, ctx));
  const target = resolveCallTarget(fn, ctx.tree, ctx.lookupNode);
  return { ...node, fn, args, target };
}

function resolveCompr(node, ctx) {
  const body = resolveBody(node.body, ctx);
  if (node.kind === 'ObjectCompr') {
    return { ...node, key: resolveTerm(node.key, ctx), value: resolveTerm(node.value, ctx), body };
  }
  return { ...node, term: resolveTerm(node.term, ctx), body };
}

export function resolveTerm(node, ctx) {
  if (!node) return node;
  switch (node.kind) {
    case 'Scalar':
      return node;
    case 'Var': {
      if (!ctx.locals.has(node.name)) {
        const alias = ctx.aliases?.get(node.name);
        if (alias !== undefined) return aliasRef(alias, [], node.text);
        if (ctx.pkgRules.has(node.name)) {
          return makePkgRef(ctx.pkgScalars, node.name, [], node.text);
        }
      }
      return node;
    }
    case 'Ref':
      return resolveRef(node, ctx);
    case 'Call':
      return resolveCall(node, ctx);
    case 'ArrayTerm':
    case 'SetTerm':
      return { ...node, items: node.items.map((x) => resolveTerm(x, ctx)) };
    case 'ObjectTerm':
      return { ...node, entries: node.entries.map(([k, v]) => [resolveTerm(k, ctx), resolveTerm(v, ctx)]) };
    case 'ArrayCompr':
    case 'SetCompr':
    case 'ObjectCompr':
      return resolveCompr(node, ctx);
    case 'Template':
      return { ...node, parts: node.parts.map((p) => (typeof p === 'string' ? p : resolveTerm(p, ctx))) };
    default:
      return node;
  }
}

function resolveWith(mods, ctx) {
  return mods.map((m) => ({
    target: resolveRef(m.target, ctx),
    value: resolveTerm(m.value, ctx),
  }));
}

export function resolveLiteral(lit, ctx) {
  const withMods = lit.with.length > 0 ? resolveWith(lit.with, ctx) : lit.with;
  switch (lit.kind) {
    case 'Expr':
      return { ...lit, term: resolveTerm(lit.term, ctx), with: withMods };
    case 'Some':
      return { ...lit, with: withMods };
    case 'SomeIn':
      return { ...lit, domain: resolveTerm(lit.domain, ctx), with: withMods };
    case 'Every':
      return { ...lit, domain: resolveTerm(lit.domain, ctx), body: resolveBody(lit.body, ctx), with: withMods };
    case 'And':
    case 'Or':
      return { ...lit, left: resolveBody(lit.left, ctx), right: resolveBody(lit.right, ctx), with: withMods };
    default:
      return { ...lit, with: withMods };
  }
}

export function resolveBody(body, ctx) {
  const locals = new Set(ctx.locals);
  collectBodyLocals(body, locals);
  const inner = { ...ctx, locals };
  return body.map((lit) => resolveLiteral(lit, inner));
}

export function resolveRule(rule, baseCtx) {
  const locals = new Set();
  if (rule.args) for (const a of rule.args) collectBoundNames(a, locals);
  collectBodyLocals(rule.body, locals);
  const ctx = { ...baseCtx, locals };
  rule.ref = { ...rule.ref, path: rule.ref.path.map((s) => resolveTerm(s, ctx)) };
  if (rule.key) rule.key = resolveTerm(rule.key, ctx);
  if (rule.value) rule.value = resolveTerm(rule.value, ctx);
  rule.body = rule.body.map((lit) => resolveLiteral(lit, ctx));
  if (rule.else) resolveRule(rule.else, baseCtx);
}
