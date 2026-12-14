// Compile checks and query root-local handling for L022-some.
import { patternVars } from '../../compiler/modules/safety.js';
import { CODES, regoError } from '../../core/errors.js';
import { compareStrings } from '../../core/value.js';
function* termChildren(term) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Ref') {
    yield term.head;
    yield* term.path;
  } else if (term.kind === 'Call') {
    yield* term.args;
  } else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    yield* term.items;
  } else if (term.kind === 'ObjectTerm') {
    for (const [k, v] of term.entries) {
      yield k;
      yield v;
    }
  } else if (term.kind === 'Template') {
    for (const part of term.parts) if (typeof part !== 'string') yield part;
  }
}
function visitNestedBodies(term, onBody) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'ArrayCompr' || term.kind === 'SetCompr') {
    visitNestedBodies(term.term, onBody);
    onBody(term.body);
    return;
  }
  if (term.kind === 'ObjectCompr') {
    visitNestedBodies(term.key, onBody);
    visitNestedBodies(term.value, onBody);
    onBody(term.body);
    return;
  }
  for (const child of termChildren(term)) visitNestedBodies(child, onBody);
}
function checkShadowInBody(body) {
  for (const lit of body) {
    if (lit.kind === 'Some') {
      for (const v of lit.vars) {
        if (v.name === 'input' || v.name === 'data') {
          throw regoError(CODES.compile, `variables must not shadow ${v.name} (use a different variable name)`);
        }
      }
    } else if (lit.kind === 'Expr') {
      visitNestedBodies(lit.term, checkShadowInBody);
    } else if (lit.kind === 'Every') {
      visitNestedBodies(lit.domain, checkShadowInBody);
      checkShadowInBody(lit.body);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      checkShadowInBody(lit.left);
      checkShadowInBody(lit.right);
    }
    for (const m of lit.with ?? []) visitNestedBodies(m.value, checkShadowInBody);
  }
}
function checkShadowInRule(rule) {
  for (const seg of rule.ref.path) visitNestedBodies(seg, checkShadowInBody);
  if (rule.key) visitNestedBodies(rule.key, checkShadowInBody);
  if (rule.value) visitNestedBodies(rule.value, checkShadowInBody);
  checkShadowInBody(rule.body);
  if (rule.else) checkShadowInRule(rule.else);
}
function checkSomeLit(lit, assigned, declared, argVars, declaredOrder) {
  for (const v of lit.vars) {
    if (argVars.has(v.name)) throw regoError(CODES.compile, `arg ${v.name} redeclared`);
    if (assigned.has(v.name)) throw regoError(CODES.compile, `var ${v.name} assigned above`);
    if (declared.has(v.name)) throw regoError(CODES.compile, `var ${v.name} declared above`);
    declared.add(v.name);
    declaredOrder.push(v.name);
  }
}
function collectUsedInTerm(term, used) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Var') {
    used.add(term.name);
    return;
  }
  if (term.kind === 'Call') collectUsedInTerm(term.fn, used);
  visitNestedBodies(term, (nested) => collectUsedInBody(nested, used));
  for (const child of termChildren(term)) collectUsedInTerm(child, used);
}
function collectUsedInBody(body, used) {
  for (const lit of body) {
    if (lit.kind === 'Expr') collectUsedInTerm(lit.term, used);
    else if (lit.kind === 'Every') {
      collectUsedInTerm(lit.domain, used);
      collectUsedInBody(lit.body, used);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      collectUsedInBody(lit.left, used);
      collectUsedInBody(lit.right, used);
    } else if (lit.kind === 'SomeIn') {
      collectUsedInTerm(lit.domain, used);
    }
    for (const m of lit.with ?? []) {
      collectUsedInTerm(m.target, used);
      collectUsedInTerm(m.value, used);
    }
  }
}
function checkUnused(declaredOrder, used) {
  for (const name of declaredOrder) {
    if (!used.has(name)) {
      const shown = name.startsWith('_$') ? '_' : name;
      throw regoError(CODES.compile, `declared var ${shown} unused`);
    }
  }
}
function checkAssignLit(term, assigned, declared) {
  if (term.kind !== 'Call' || term.infix !== ':=') return;
  const vars = [];
  patternVars(term.args[0], vars);
  for (const name of vars) {
    if (declared.has(name)) throw regoError(CODES.compile, `var ${name} declared above`);
    assigned.add(name);
  }
}
function checkDeclsInBody(body, assigned, declared, argVars = new Set(), extraUsed = new Set()) {
  const checkFresh = (nested) => checkDeclsInBody(nested, new Set(), new Set());
  const declaredOrder = [];
  for (const lit of body) {
    if (lit.kind === 'Some') {
      checkSomeLit(lit, assigned, declared, argVars, declaredOrder);
    } else if (lit.kind === 'Expr') {
      checkAssignLit(lit.term, assigned, declared);
      visitNestedBodies(lit.term, checkFresh);
    } else if (lit.kind === 'Every') {
      visitNestedBodies(lit.domain, checkFresh);
      const headVars = [];
      if (lit.key) patternVars(lit.key, headVars);
      patternVars(lit.value, headVars);
      checkDeclsInBody(lit.body, new Set(), new Set(headVars));
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      checkDeclsInBody(lit.left, new Set(assigned), new Set(declared));
      checkDeclsInBody(lit.right, new Set(assigned), new Set(declared));
    }
    for (const m of lit.with ?? []) visitNestedBodies(m.value, checkFresh);
  }
  const used = new Set(extraUsed);
  collectUsedInBody(body, used);
  checkUnused(declaredOrder, used);
}
function checkDeclsInRule(rule) {
  const checkFresh = (nested) => checkDeclsInBody(nested, new Set(), new Set());
  for (const seg of rule.ref.path) visitNestedBodies(seg, checkFresh);
  if (rule.key) visitNestedBodies(rule.key, checkFresh);
  if (rule.value) visitNestedBodies(rule.value, checkFresh);
  const argVars = [];
  if (rule.args) for (const arg of rule.args) patternVars(arg, argVars);
  const headUsed = new Set();
  for (const seg of rule.ref.path) collectUsedInTerm(seg, headUsed);
  if (rule.key) collectUsedInTerm(rule.key, headUsed);
  if (rule.value) collectUsedInTerm(rule.value, headUsed);
  checkDeclsInBody(rule.body, new Set(argVars), new Set(), new Set(argVars), headUsed);
  if (rule.else) checkDeclsInRule(rule.else);
}
function rewriteRootRef(term, rootLocals) {
  if (!term || typeof term !== 'object') return term;
  if (term.kind === 'Ref' && term.head.kind === 'Var' && term.path.length === 0 && rootLocals.has(term.head.name)) {
    return term.head;
  }
  if (term.kind === 'Ref') return { ...term, path: term.path.map((s) => rewriteRootRef(s, rootLocals)) };
  if (term.kind === 'Call') return { ...term, args: term.args.map((a) => rewriteRootRef(a, rootLocals)) };
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    return { ...term, items: term.items.map((x) => rewriteRootRef(x, rootLocals)) };
  }
  if (term.kind === 'ObjectTerm') {
    return { ...term, entries: term.entries.map(([k, v]) => [rewriteRootRef(k, rootLocals), rewriteRootRef(v, rootLocals)]) };
  }
  if (term.kind === 'Template') {
    return { ...term, parts: term.parts.map((p) => (typeof p === 'string' ? p : rewriteRootRef(p, rootLocals))) };
  }
  return term;
}
function addMatchingPattern(term, rootLocals, bound) {
  const vars = [];
  patternVars(term, vars);
  for (const name of vars) if (rootLocals.has(name)) bound.add(name);
}
function scanRootCall(term, rootLocals, used, bound) {
  if (term.infix === ':=') {
    addMatchingPattern(term.args[0], rootLocals, bound);
  } else if (term.infix === '=') {
    const [a, b] = term.args;
    const sameSelf = a.kind === 'Var' && b.kind === 'Var' && a.name === b.name;
    if (!sameSelf) {
      addMatchingPattern(a, rootLocals, bound);
      addMatchingPattern(b, rootLocals, bound);
    }
  } else if (term.infix === null && term.args.length > 0) {
    addMatchingPattern(term.args[term.args.length - 1], rootLocals, bound);
  }
  for (const arg of term.args) scanRootUse(arg, rootLocals, used, bound);
}
function scanRootUse(term, rootLocals, used, bound) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Var') {
    if (rootLocals.has(term.name)) used.add(term.name);
    return;
  }
  if (term.kind === 'Ref') {
    scanRootUse(term.head, rootLocals, used, bound);
    for (const seg of term.path) {
      if (seg.kind === 'Var' && rootLocals.has(seg.name)) bound.add(seg.name);
      else scanRootUse(seg, rootLocals, used, bound);
    }
    return;
  }
  if (term.kind === 'Call') {
    scanRootCall(term, rootLocals, used, bound);
    return;
  }
  for (const child of termChildren(term)) scanRootUse(child, rootLocals, used, bound);
}
function handleQueryRootSome(program) {
  const rootLocals = new Set();
  for (const lit of program.query) {
    if (lit.kind !== 'Some') continue;
    for (const v of lit.vars) {
      if (v.name === 'input' || v.name === 'data') rootLocals.add(v.name);
    }
  }
  if (rootLocals.size === 0) return;
  program.query = program.query.map((lit) => (
    lit.kind === 'Expr' ? { ...lit, term: rewriteRootRef(lit.term, rootLocals) } : lit
  ));
  const used = new Set();
  const bound = new Set();
  for (const lit of program.query) {
    if (lit.kind === 'Expr') scanRootUse(lit.term, rootLocals, used, lit.negated ? new Set() : bound);
  }
  for (const name of used) {
    if (!bound.has(name)) throw regoError(CODES.unsafeVar, `var ${name === 'data' ? '_' : name} is unsafe`);
  }
}
function scanSomeRefInTerm(term) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Ref' && term.head.kind === 'Var' && term.head.name === 'some' && term.path.length > 0) {
    throw regoError(CODES.parse, 'unexpected some keyword');
  }
  if (term.kind === 'Call') scanSomeRefInTerm(term.fn);
  visitNestedBodies(term, scanSomeRefInBody);
  for (const child of termChildren(term)) scanSomeRefInTerm(child);
}
function scanSomeRefInBody(body) {
  for (const lit of body) {
    if (lit.kind === 'Expr') scanSomeRefInTerm(lit.term);
    else if (lit.kind === 'Every') {
      scanSomeRefInTerm(lit.domain);
      scanSomeRefInBody(lit.body);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      scanSomeRefInBody(lit.left);
      scanSomeRefInBody(lit.right);
    } else if (lit.kind === 'SomeIn') scanSomeRefInTerm(lit.domain);
    for (const m of lit.with ?? []) {
      scanSomeRefInTerm(m.target);
      scanSomeRefInTerm(m.value);
    }
  }
}
function scanSomeRefInRule(rule) {
  if (rule.ref.head.kind === 'Var' && rule.ref.head.name === 'some') {
    throw regoError(CODES.parse, 'unexpected some keyword');
  }
  for (const seg of rule.ref.path) scanSomeRefInTerm(seg);
  if (rule.key) scanSomeRefInTerm(rule.key);
  if (rule.value) scanSomeRefInTerm(rule.value);
  scanSomeRefInBody(rule.body);
  if (rule.else) scanSomeRefInRule(rule.else);
}
/** Runs L022-some compile checks (shadowing, declaration collisions, query root-local handling). */
export function checkSomeProgram(program) {
  const ordered = program.modules
    .map((mod, idx) => ({ mod, name: `module-${idx}.rego` }))
    .sort((a, b) => compareStrings(a.name, b.name))
    .map((entry) => entry.mod);
  for (const mod of ordered) for (const rule of mod.rules) scanSomeRefInRule(rule);
  scanSomeRefInBody(program.query);
  for (const mod of ordered) {
    for (const rule of mod.rules) {
      checkDeclsInRule(rule);
      checkShadowInRule(rule);
    }
  }
  checkDeclsInBody(program.query, new Set(), new Set());
  handleQueryRootSome(program);
  program.query = program.query.filter((lit) => lit.kind !== 'Some');
}
