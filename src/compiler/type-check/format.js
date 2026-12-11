// Formatting and AST helpers for L035-type-check.

import { KEYWORDS } from '../../core/syntax.js';
import { textOf } from '../../core/text.js';
import { compareStrings } from '../../core/value.js';
import { treeNodeAt, writtenKey } from '../modules.js';

export { writtenKey };

const IDENT_SEG = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const KEYWORD_SET = new Set(KEYWORDS);

/** Sort modules in OPA's file-name order (module-0.rego, module-1.rego, module-10.rego, module-2.rego). */
export function sortModules(modules) {
  const order = modules.map((_, idx) => idx);
  order.sort((a, b) => compareStrings(`module-${a}.rego`, `module-${b}.rego`));
  return order.map((idx) => modules[idx]);
}

/** Leading ground segments of a rule head ref (rule name + leading Scalar path segments). */
export function headGroundPrefix(ref) {
  const stop = ref.path.findIndex((seg) => seg.kind !== 'Scalar');
  const ground = stop === -1 ? ref.path : ref.path.slice(0, stop);
  return [ref.head.name, ...ground.map((seg) => seg.value)];
}

/** Look up a node in program.tree at `path`. */
export const lookupTreeNode = treeNodeAt;

/** Format a Ref AST node as OPA's ast.Ref.String() writes it. */
export function formatRef(ref) {
  if (!ref || ref.kind !== 'Ref') return ref?.text ?? ref?.name ?? '';
  let out = ref.head.kind === 'Var' ? (ref.head.text || ref.head.name) : (ref.head.text ?? '');
  for (const seg of ref.path) {
    if (seg.kind === 'Scalar') {
      if (typeof seg.value === 'string' && IDENT_SEG.test(seg.value) && !KEYWORD_SET.has(seg.value)) {
        out += `.${seg.value}`;
      } else {
        out += `[${textOf(seg.value)}]`;
      }
    } else if (seg.kind === 'Var') {
      out += `[${seg.text || seg.name}]`;
    } else {
      out += `[${seg.text ?? ''}]`;
    }
  }
  return out;
}

/** Collect formatted `with` target refs on a literal, or null if none. */
export function collectWithTargets(lit, outer) {
  const mods = lit.with;
  if (!mods || mods.length === 0) return outer;
  const set = new Set(outer ?? []);
  for (const m of mods) set.add(formatRef(m.target));
  return set;
}
