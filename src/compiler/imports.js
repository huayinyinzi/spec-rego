// L016-imports: Imports stage — validates import paths/aliases/no-ops, checks shadowing, rewrites refs.

import { CODES, compileErrors } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import { refPathText } from '../core/text.js';
import { compareStrings, isString } from '../core/value.js';
import { rewriteRule } from './imports/rewrite.js';

const FUTURE_KEYWORDS = new Set(['in', 'every', 'if', 'contains', 'and', 'or', 'not']);
const REGO_VERSIONS = new Set(['v1', 'v2']);

function orderModules(modules) {
  const indexed = [];
  for (let i = 0; i < modules.length; i += 1) {
    indexed.push([`module-${i}.rego`, modules[i]]);
  }
  indexed.sort((a, b) => compareStrings(a[0], b[0]));
  return indexed.map((pair) => pair[1]);
}

function formatImport(imp) {
  const head = imp.path.head.name;
  const tail = refPathText(imp.path.path.map((s) => s.value)).slice(4);
  const base = `import ${head}${tail}`;
  return imp.alias !== null ? `${base} as ${imp.alias}` : base;
}

function validateSpecialImport(head, segs, alias) {
  if (alias !== null) {
    return { code: CODES.parse, message: `import ${head} cannot be aliased` };
  }
  if (head === 'rego') {
    if (segs.length !== 1 || !REGO_VERSIONS.has(segs[0])) {
      return { code: CODES.parse, message: `invalid rego import: ${segs.join('.') || 'rego'}` };
    }
    return null;
  }
  if (segs.length === 0 || segs[0] !== 'keywords' || segs.length > 2) {
    return { code: CODES.parse, message: `invalid future import: ${segs.join('.') || 'future'}` };
  }
  if (segs.length === 2 && !FUTURE_KEYWORDS.has(segs[1])) {
    return { code: CODES.parse, message: `unexpected keyword: ${segs[1]}` };
  }
  return null;
}

function validateImportSyntax(imp) {
  for (const seg of imp.path.path) {
    if (seg.kind !== 'Scalar' || !isString(seg.value)) {
      return { code: CODES.parse, message: 'invalid import, path operands must be strings' };
    }
  }
  if (imp.alias === 'input' || imp.alias === 'data') {
    return { code: CODES.parse, message: `unexpected import alias, must not be a reserved name, got: ${imp.alias}` };
  }
  const head = imp.path.head.name;
  if (head === 'rego' || head === 'future') {
    return validateSpecialImport(head, imp.path.path.map((s) => s.value), imp.alias);
  }
  return null;
}

function importLocalName(imp) {
  if (imp.alias !== null) return imp.alias;
  const path = imp.path.path;
  if (path.length === 0) return imp.path.head.name;
  return path[path.length - 1].value;
}

function collectModuleAliases(mod, errors) {
  const seen = new Map();
  const aliases = new Map();
  for (const imp of mod.imports ?? []) {
    const head = imp.path.head.name;
    const text = formatImport(imp);
    const name = importLocalName(imp);
    if (name === '_') continue;
    // No-op imports (rego.v1, future.keywords.*) take part in shadowing by local name too.
    const first = seen.get(name);
    if (first !== undefined) {
      errors.push({ code: CODES.compile, message: `import must not shadow ${first}` });
      continue;
    }
    seen.set(name, text);
    if ((head === 'data' || head === 'input') && (imp.path.path.length > 0 || name !== head)) {
      aliases.set(name, imp.path);
    }
  }
  return aliases;
}

/** resolveImports(program): the `imports` stage — validates imports, checks shadowing, rewrites module ASTs. */
export function resolveImports(program) {
  const ordered = orderModules(program.modules);

  const parseErrs = [];
  for (const mod of ordered) {
    for (const imp of mod.imports ?? []) {
      const err = validateImportSyntax(imp);
      if (err !== null) parseErrs.push(err);
    }
  }
  if (parseErrs.length > 0) throw compileErrors(parseErrs);

  const compileErrs = [];
  const plans = [];
  for (const mod of ordered) {
    const aliases = collectModuleAliases(mod, compileErrs);
    plans.push({ mod, aliases });
  }
  if (compileErrs.length > 0) throw compileErrors(compileErrs);

  for (const { mod, aliases } of plans) {
    if (aliases.size > 0) {
      for (const rule of mod.rules) rewriteRule(rule, aliases);
    }
    mod.imports = [];
  }
}

defineStage('imports', resolveImports);
