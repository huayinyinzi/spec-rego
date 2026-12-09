// Base-document conflicts for L004-modules: a rule whose path already holds a base value (or sits under a
// non-object base value) is OPA's compile-time `conflicting rule for data path ... found`.

import { CODES, regoError } from '../../core/errors.js';
import { isArray, isNumber, isObject, isString } from '../../core/value.js';
import { writtenKey } from '../modules.js';

function headGroundPrefix(ref) {
  const out = [ref.head.name];
  for (const seg of ref.path) {
    if (seg.kind !== 'Scalar') break;
    out.push(seg.value);
  }
  return out;
}

function baseChild(val, seg) {
  if (isObject(val)) {
    if (isString(seg)) return val.get(seg);
    if (isNumber(seg)) return val.get(seg.text);
    return undefined;
  }
  if (isArray(val) && isNumber(seg)) {
    const idx = Number(seg.text);
    return Number.isInteger(idx) && idx >= 0 && idx < val.length ? val[idx] : undefined;
  }
  return undefined;
}

function pathText(path) {
  return path.map((seg) => (isNumber(seg) ? seg.text : String(seg))).join('/');
}

function conflictsAt(base, path) {
  let cur = base;
  for (let i = 0; i < path.length; i++) {
    if (cur === undefined) return false;
    if (!isObject(cur) && !isArray(cur)) return true;
    cur = baseChild(cur, path[i]);
  }
  return cur !== undefined;
}

/** Throw OPA's conflicting-rule error for the first rule path (file-name order, then source order) that collides with `base`. */
export function checkBaseConflicts(modules, base) {
  const ordered = modules
    .map((mod, idx) => ({ mod, name: `module-${idx}.rego` }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set();
  for (const { mod } of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      if (rule.kind === 'function') continue;
      const fullPath = [...pkgPath, ...headGroundPrefix(rule.ref)];
      const dedupe = fullPath.map(writtenKey).join('/');
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      if (conflictsAt(base, fullPath)) {
        throw regoError(CODES.compile, `conflicting rule for data path ${pathText(fullPath)} found`);
      }
    }
  }
}
