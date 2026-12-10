// L004-modules: Modules into a program (DESIGN.md "Compile stages" and "Rules and documents").

import { CODES, compileErrors } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import { compareStrings, isNumber, keyOf } from '../core/value.js';
import { runChecks } from './modules/checks.js';
import { resolveBody, resolveRule } from './modules/resolve.js';

/** The tree child map key for a segment value: numbers by exact text, others by canonical value key. */
export function writtenKey(v) {
  return isNumber(v) ? `n:${v.text}` : keyOf(v);
}

/** treeNodeAt(tree, path): the rule tree node at `path` (an array of key values), or undefined. */
export function treeNodeAt(tree, path) {
  let node = tree;
  for (const seg of path) {
    if (node === undefined) return undefined;
    node = node.children.get(writtenKey(seg));
  }
  return node;
}

function makeNode(key, path) {
  return { key, path, children: new Map(), rules: null };
}

function ensureNode(tree, path) {
  let node = tree;
  const cur = [];
  for (const seg of path) {
    cur.push(seg);
    const k = writtenKey(seg);
    let child = node.children.get(k);
    if (child === undefined) {
      child = makeNode(seg, [...cur]);
      node.children.set(k, child);
    }
    node = child;
  }
  return node;
}

function headGroundPrefix(ref) {
  const out = [ref.head.name];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar') break;
    out.push(seg.value);
  }
  return out;
}

function addRuleToTree(tree, pkgPath, rule) {
  const fullPath = [...pkgPath, ...headGroundPrefix(rule.ref)];
  const node = ensureNode(tree, fullPath);
  if (node.rules === null) {
    node.rules = { path: fullPath, kind: rule.kind, rules: [], default: null, kinds: new Set(), defaults: [] };
  }
  node.rules.kinds.add(rule.kind);
  if (rule.default) {
    node.rules.default = rule;
    node.rules.defaults.push(rule);
  } else node.rules.rules.push(rule);
}

function sortModulesByFileName(modules) {
  return modules
    .map((mod, idx) => ({ mod, name: `module-${idx}.rego` }))
    .sort((a, b) => compareStrings(a.name, b.name))
    .map((entry) => entry.mod);
}

function compileModules(program) {
  const tree = makeNode(null, []);
  const ordered = sortModulesByFileName(program.modules);
  const pkgRuleMap = new Map();

  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    ensureNode(tree, pkgPath);
    const pkgKey = pkgPath.map(writtenKey).join('/');
    let names = pkgRuleMap.get(pkgKey);
    if (names === undefined) {
      names = new Set();
      pkgRuleMap.set(pkgKey, names);
    }
    for (const rule of mod.rules) {
      names.add(rule.ref.head.name);
      addRuleToTree(tree, pkgPath, rule);
    }
  }

  program.tree = tree;

  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    const pkgKey = pkgPath.map(writtenKey).join('/');
    const aliases = new Map();
    for (const imp of mod.imports ?? []) {
      const head = imp.path.head.name;
      if (head !== 'data' && head !== 'input') continue;
      const last = imp.path.path[imp.path.path.length - 1];
      const name = imp.alias ?? (typeof last?.value === 'string' ? last.value : null);
      if (name === null) continue;
      const first = aliases.get(name);
      if (first !== undefined) {
        throw compileErrors([{ code: CODES.compile, message: `import must not shadow ${first.text}` }]);
      }
      aliases.set(name, { ref: imp.path, text: imp.text });
    }
    const baseCtx = {
      tree,
      lookupNode: treeNodeAt,
      pkgScalars: mod.package.path,
      pkgRules: pkgRuleMap.get(pkgKey) ?? new Set(),
      locals: new Set(),
      aliases,
    };
    for (const rule of mod.rules) resolveRule(rule, baseCtx);
  }

  const queryCtx = {
    tree, lookupNode: treeNodeAt, pkgScalars: [], pkgRules: new Set(), locals: new Set(), aliases: new Map(),
  };
  program.query = resolveBody(program.query, queryCtx);

  runChecks(ordered, tree, program.query);
}

defineStage('modules', compileModules);
