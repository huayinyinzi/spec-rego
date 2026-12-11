// AST alias rewriting for L016-imports with lexical scoping across rules, bodies, comprehensions, and `every`.

function bindPatternVars(pattern, scope) {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.kind === 'Var') {
    scope.add(pattern.name);
    return;
  }
  if (pattern.kind === 'ArrayTerm' || pattern.kind === 'SetTerm') {
    for (const el of pattern.items) bindPatternVars(el, scope);
    return;
  }
  if (pattern.kind === 'ObjectTerm') {
    for (const pair of pattern.entries) bindPatternVars(pair[1], scope);
  }
}

function bindBodyLocals(literals, scope) {
  for (const lit of literals) {
    if (lit.kind === 'Expr' && lit.term.kind === 'Call' && lit.term.infix === ':=') {
      bindPatternVars(lit.term.args[0], scope);
    } else if (lit.kind === 'Some') {
      for (const v of lit.vars) scope.add(v.name);
    } else if (lit.kind === 'SomeIn') {
      if (lit.key) bindPatternVars(lit.key, scope);
      bindPatternVars(lit.value, scope);
    }
  }
}

function makeExpandedRef(targetRef, suffix, text) {
  const rootName = targetRef.head.name;
  return {
    kind: 'Ref',
    text,
    head: { kind: 'Var', name: rootName, text: rootName },
    path: [...targetRef.path, ...suffix],
  };
}

function rewriteRefNode(ref, scope, aliases) {
  const nextPath = ref.path.map((seg) => rewriteExpr(seg, scope, aliases));
  if (ref.head.kind === 'Var' && !scope.has(ref.head.name)) {
    const target = aliases.get(ref.head.name);
    if (target !== undefined) return makeExpandedRef(target, nextPath, ref.text);
  }
  return { ...ref, head: rewriteExpr(ref.head, scope, aliases), path: nextPath };
}

function rewriteComprNode(compr, outerScope, aliases) {
  const innerScope = new Set(outerScope);
  bindBodyLocals(compr.body, innerScope);
  const nextBody = compr.body.map((lit) => rewriteStmt(lit, innerScope, aliases));
  if (compr.kind === 'ObjectCompr') {
    return {
      ...compr,
      key: rewriteExpr(compr.key, innerScope, aliases),
      value: rewriteExpr(compr.value, innerScope, aliases),
      body: nextBody,
    };
  }
  return { ...compr, term: rewriteExpr(compr.term, innerScope, aliases), body: nextBody };
}

function rewriteCallNode(call, scope, aliases) {
  const nextFn = rewriteRefNode(call.fn, scope, aliases);
  const nextArgs = call.args.map((arg) => rewriteExpr(arg, scope, aliases));
  return { ...call, fn: nextFn, args: nextArgs };
}

function rewriteVarNode(node, scope, aliases) {
  if (scope.has(node.name)) return node;
  const target = aliases.get(node.name);
  return target !== undefined ? makeExpandedRef(target, [], node.text) : node;
}

function rewriteCollection(node, scope, aliases) {
  if (node.kind === 'ObjectTerm') {
    return {
      ...node,
      entries: node.entries.map(([k, v]) => [rewriteExpr(k, scope, aliases), rewriteExpr(v, scope, aliases)]),
    };
  }
  return { ...node, items: node.items.map((el) => rewriteExpr(el, scope, aliases)) };
}

function rewriteExpr(node, scope, aliases) {
  if (!node || node.kind === 'Scalar') return node;
  if (node.kind === 'Var') return rewriteVarNode(node, scope, aliases);
  if (node.kind === 'Ref') return rewriteRefNode(node, scope, aliases);
  if (node.kind === 'Call') return rewriteCallNode(node, scope, aliases);
  if (node.kind === 'ArrayTerm' || node.kind === 'SetTerm' || node.kind === 'ObjectTerm') {
    return rewriteCollection(node, scope, aliases);
  }
  if (node.kind === 'ArrayCompr' || node.kind === 'SetCompr' || node.kind === 'ObjectCompr') {
    return rewriteComprNode(node, scope, aliases);
  }
  if (node.kind === 'Template') {
    return {
      ...node,
      parts: node.parts.map((part) => (typeof part === 'string' ? part : rewriteExpr(part, scope, aliases))),
    };
  }
  return node;
}

function rewriteModifiers(mods, scope, aliases) {
  if (mods.length === 0) return mods;
  return mods.map((mod) => ({
    target: rewriteRefNode(mod.target, scope, aliases),
    value: rewriteExpr(mod.value, scope, aliases),
  }));
}

function rewriteEveryStmt(lit, outerScope, aliases, withMods) {
  const loopScope = new Set(outerScope);
  if (lit.key) bindPatternVars(lit.key, loopScope);
  bindPatternVars(lit.value, loopScope);
  const nextDomain = rewriteExpr(lit.domain, loopScope, aliases);
  const nextBody = rewriteBlock(lit.body, loopScope, aliases);
  return { ...lit, domain: nextDomain, body: nextBody, with: withMods };
}

function rewriteStmt(lit, scope, aliases) {
  const withMods = rewriteModifiers(lit.with, scope, aliases);
  if (lit.kind === 'Expr') {
    return { ...lit, term: rewriteExpr(lit.term, scope, aliases), with: withMods };
  }
  if (lit.kind === 'Some') return { ...lit, with: withMods };
  if (lit.kind === 'SomeIn') {
    return {
      ...lit,
      key: lit.key ? rewriteExpr(lit.key, scope, aliases) : lit.key,
      value: rewriteExpr(lit.value, scope, aliases),
      domain: rewriteExpr(lit.domain, scope, aliases),
      with: withMods,
    };
  }
  if (lit.kind === 'Every') return rewriteEveryStmt(lit, scope, aliases, withMods);
  if (lit.kind === 'And' || lit.kind === 'Or') {
    return {
      ...lit,
      left: rewriteBlock(lit.left, scope, aliases),
      right: rewriteBlock(lit.right, scope, aliases),
      with: withMods,
    };
  }
  return { ...lit, with: withMods };
}

function rewriteBlock(literals, outerScope, aliases) {
  const scope = new Set(outerScope);
  bindBodyLocals(literals, scope);
  return literals.map((lit) => rewriteStmt(lit, scope, aliases));
}

/** rewriteRule(rule, aliases): rewrites import aliases inside `rule` and its `else` chain in place. */
export function rewriteRule(rule, aliases) {
  const scope = new Set();
  if (rule.args) {
    for (const arg of rule.args) bindPatternVars(arg, scope);
  }
  bindBodyLocals(rule.body, scope);
  rule.ref = { ...rule.ref, path: rule.ref.path.map((seg) => rewriteExpr(seg, scope, aliases)) };
  if (rule.key) rule.key = rewriteExpr(rule.key, scope, aliases);
  if (rule.value) rule.value = rewriteExpr(rule.value, scope, aliases);
  rule.body = rule.body.map((lit) => rewriteStmt(lit, scope, aliases));
  if (rule.else) rewriteRule(rule.else, aliases);
}
