// L095-annotations: METADATA comment blocks: their YAML, scopes and placement, the annotation errors.

import { CODES, compileErrors } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import { compareStrings } from '../core/value.js';
import { assignTargets, extractBlocks, locateStatements } from './annotations/locate.js';
import { validateAnnotation } from './annotations/validate.js';
import { parseYaml } from './annotations/yaml.js';

function pathKey(segments) {
  return JSON.stringify(segments);
}

function ruleDocPath(pkgPath, rule) {
  const segs = [...pkgPath, rule.ref.head.name];
  for (const s of rule.ref.path) {
    if (s.kind !== 'Scalar') break;
    segs.push(s.value);
  }
  return segs;
}

function sortModules(modules) {
  return modules
    .map((mod, idx) => ({ mod, idx, name: `module-${idx}.rego` }))
    .sort((a, b) => compareStrings(a.name, b.name));
}

function processBlock(block, mod, errors) {
  if (block.yaml.trim() === '') {
    errors.push({ code: CODES.parse, message: 'expected METADATA block, found whitespace' });
    return null;
  }
  let raw;
  try {
    raw = parseYaml(block.yaml);
  } catch (err) {
    errors.push({ code: CODES.parse, message: err.message });
    return null;
  }
  const { scope, error } = validateAnnotation(raw, block.target.kind);
  if (error !== null) {
    errors.push(error);
    return null;
  }
  const ann = { ...raw, scope };
  if (block.target.kind === 'package') {
    mod.annotations.push(ann);
  } else {
    mod.rules[block.target.index].annotations.push(ann);
  }
  return ann;
}

function checkRedeclarations(records, errors) {
  const seenPkg = new Map();
  const seenSub = new Map();
  const seenDoc = new Map();
  for (const rec of records) {
    if (rec.scope === 'package') {
      const k = pathKey(rec.pkgPath);
      if (seenPkg.has(k)) errors.push({ code: CODES.type, message: `package annotation redeclared: ${seenPkg.get(k)}` });
      else seenPkg.set(k, rec.loc);
    } else if (rec.scope === 'subpackages') {
      const k = pathKey(rec.pkgPath);
      if (seenSub.has(k)) errors.push({ code: CODES.type, message: `subpackages annotation redeclared: ${seenSub.get(k)}` });
      else seenSub.set(k, rec.loc);
    } else if (rec.scope === 'document') {
      const k = pathKey(rec.docPath);
      if (seenDoc.has(k)) errors.push({ code: CODES.type, message: `document annotation redeclared: ${seenDoc.get(k)}` });
      else seenDoc.set(k, rec.loc);
    }
  }
}

function initModuleAnnotations(mod) {
  mod.annotations = [];
  for (const rule of mod.rules) rule.annotations = [];
}

/** parseAnnotations(program): the `annotations` stage: each METADATA block read and attached to its rule, package or document. */
export function parseAnnotations(program) {
  const ordered = sortModules(program.modules ?? []);
  const errors = [];
  const records = [];

  for (const { mod, idx } of ordered) {
    initModuleAnnotations(mod);
    const pkgPath = mod.package.path.map((s) => s.value);
    const locs = locateStatements(mod);
    const blocks = assignTargets(extractBlocks(mod.comments ?? []), mod, locs);

    for (const block of blocks) {
      const ann = processBlock(block, mod, errors);
      if (ann !== null) {
        const docPath = block.target.kind === 'rule' ? ruleDocPath(pkgPath, mod.rules[block.target.index]) : pkgPath;
        records.push({ scope: ann.scope, pkgPath, docPath, annotation: ann, loc: `module-${idx}.rego:${block.startLine}` });
      }
    }
  }

  checkRedeclarations(records, errors);
  if (errors.length > 0) throw compileErrors(errors);
  program.annotations = records;
}

defineStage('annotations', parseAnnotations);
