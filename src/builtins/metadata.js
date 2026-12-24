// L096-metadata: rego.metadata.rule, rego.metadata.chain. The active rule comes from core/eval.js's
// rule stack; annotations come from L095-annotations (rule.annotations and program.annotations records
// {scope, pkgPath, docPath, annotation}). Outside a rule both builtins are undefined, as in OPA.

import { intercept } from '../core/eval.js';
import { CODES, regoError } from '../core/errors.js';
import { num } from '../core/number.js';
import { defineBuiltin } from '../core/registry.js';
import { EMPTY_OBJECT, arrayOf, isNumber, isObject, objectOf } from '../core/value.js';

function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !isNumber(v) && !isObject(v);
}

function samePath(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((x, i) => segmentText(x) === segmentText(b[i]));
}

function segmentText(seg) {
  if (typeof seg === 'string') return seg;
  if (isNumber(seg)) return normalizeNumberText(seg.text);
  return String(seg);
}

// YAML numbers reach annotations as RegoNumbers keeping their written text (1.0, 1e3); OPA's annotation
// JSON prints the value (1, 1000), so numbers are reprinted without trailing zeros or exponent form.
function normalizeNumberText(text) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (m === null) return text;
  const digits = (m[2] + (m[3] ?? '')).replace(/^0+(?=\d)/, '');
  const exp = Number(m[4] ?? 0) - (m[3] ?? '').length;
  let out;
  if (exp >= 0) out = digits + '0'.repeat(exp);
  else if (digits.length > -exp) out = `${digits.slice(0, digits.length + exp)}.${digits.slice(digits.length + exp)}`;
  else out = `0.${'0'.repeat(-exp - digits.length)}${digits}`;
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return out === '0' ? '0' : m[1] + out;
}

// An annotation number as OPA prints it: a YAML float is a float64, a YAML integer an int64
// (a positive one past int64 wraps through uint64), an integer past uint64 a float64.
function annotationNumber(text) {
  if (/[.eE]/.test(text)) return num(floatText(Number(text)));
  const bi = BigInt(text);
  if (bi >= -(2n ** 63n) && bi < 2n ** 64n) return num(BigInt.asIntN(64, bi).toString());
  return num(floatText(Number(text)));
}

// A float64 as OPA prints an annotation number (Go %g shortest): exponent form from 1e6 up and
// below 1e-4, decimal form between.
function floatText(n) {
  if (n === 0) return Object.is(n, -0) ? '-0' : '0';
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(n.toExponential());
  const sign = m[1];
  const digits = m[2] + (m[3] ?? '');
  const exp = Number(m[4]);
  if (exp >= 6 || exp < -4) {
    const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const e = `${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
    return `${sign}${mant}e${e}`;
  }
  if (exp >= digits.length - 1) return sign + digits + '0'.repeat(exp - digits.length + 1);
  if (exp >= 0) return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
  return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
}

function toValue(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (isNumber(v)) return annotationNumber(v.text);
  if (typeof v === 'number') return num(v);
  if (Array.isArray(v)) return arrayOf(v.map(toValue));
  if (isObject(v)) return v;
  if (isPlain(v)) return objectOf(Object.entries(v).map(([k, val]) => [k, toValue(val)]));
  return String(v);
}

// A ref written in an annotation ("input.x", 'schema["acl-schema"]') as its path segments.
function refSegments(text) {
  const out = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)|\[\s*"((?:[^"\\]|\\.)*)"\s*\]|\[\s*([^\]]+?)\s*\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(JSON.parse(`"${m[2]}"`));
    else out.push(m[3]);
  }
  return out;
}

function authorObject(a) {
  const entries = [];
  let name;
  let email;
  if (typeof a === 'string') {
    const m = /^(.*?)\s*<([^<>]*)>$/.exec(a.trim());
    if (m !== null) {
      name = m[1].trim();
      email = m[2].trim();
    } else name = a.trim();
  } else if (isPlain(a)) {
    name = a.name;
    email = a.email;
  }
  if (typeof name === 'string' && name !== '') entries.push(['name', name]);
  if (typeof email === 'string' && email !== '') entries.push(['email', email]);
  return objectOf(entries);
}

function relatedObject(r) {
  const entries = [];
  if (typeof r === 'string') entries.push(['ref', r]);
  else if (isPlain(r)) {
    if (typeof r.ref === 'string' && r.ref !== '') entries.push(['ref', r.ref]);
    if (typeof r.description === 'string' && r.description !== '') entries.push(['description', r.description]);
  }
  return objectOf(entries);
}

function schemaObject(entry) {
  if (!isPlain(entry)) return toValue(entry);
  const keys = Object.keys(entry);
  if (keys.length === 0) return EMPTY_OBJECT;
  const path = arrayOf(refSegments(keys[0]));
  const val = entry[keys[0]];
  if (typeof val === 'string') return objectOf([['path', path], ['schema', arrayOf(refSegments(val))]]);
  return objectOf([['path', path], ['definition', toValue(val)]]);
}

// The annotation as OPA prints it: empty fields omitted, compile never included.
function annotationObject(ann) {
  const entries = [['scope', ann.scope]];
  for (const k of ['title', 'description']) {
    if (typeof ann[k] === 'string' && ann[k] !== '') entries.push([k, ann[k]]);
  }
  if (Array.isArray(ann.authors) && ann.authors.length > 0) {
    entries.push(['authors', arrayOf(ann.authors.map(authorObject))]);
  }
  if (Array.isArray(ann.organizations) && ann.organizations.length > 0) {
    entries.push(['organizations', arrayOf(ann.organizations.map((o) => String(o)))]);
  }
  if (Array.isArray(ann.related_resources) && ann.related_resources.length > 0) {
    entries.push(['related_resources', arrayOf(ann.related_resources.map(relatedObject))]);
  }
  if (Array.isArray(ann.schemas) && ann.schemas.length > 0) {
    entries.push(['schemas', arrayOf(ann.schemas.map(schemaObject))]);
  }
  if (ann.entrypoint === true) entries.push(['entrypoint', true]);
  for (const k of ['labels', 'custom']) {
    if (isPlain(ann[k]) && Object.keys(ann[k]).length > 0) entries.push([k, toValue(ann[k])]);
  }
  return objectOf(entries);
}

// Where the active rule sits: its package path and document path (package + head ground prefix).
function locate(program, rule) {
  for (const mod of program?.modules ?? []) {
    const pkgPath = (mod.package?.path ?? []).map((s) => s.value);
    for (const root of mod.rules ?? []) {
      let cur = root;
      while (cur) {
        if (cur === rule) {
          const docPath = [...pkgPath, root.ref.head.name];
          for (const seg of root.ref.path) {
            if (seg.kind !== 'Scalar') break;
            docPath.push(seg.value);
          }
          return { pkgPath, docPath };
        }
        cur = cur.else;
      }
    }
  }
  return null;
}

// The active rule is the lexical rule whose body/value/key contains the metadata call node: index every
// AST object under each rule (else branches are their own rule) and set it while that call evaluates.
const nodeToRule = new WeakMap();
const indexedPrograms = new WeakSet();
let activeRule;

function indexNodes(node, rule, seen) {
  if (node === null || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (!Array.isArray(node)) nodeToRule.set(node, rule);
  for (const [key, val] of Object.entries(node)) {
    if (key === 'else' || key === 'annotations') continue;
    indexNodes(val, rule, seen);
  }
}

function ensureRuleIndex(program) {
  if (!program || typeof program !== 'object' || indexedPrograms.has(program)) return;
  indexedPrograms.add(program);
  for (const mod of program.modules ?? []) {
    for (const rule of mod?.rules ?? []) {
      let cur = rule;
      while (cur) {
        const seen = new Set();
        indexNodes(cur.body, cur, seen);
        indexNodes(cur.value, cur, seen);
        indexNodes(cur.key, cur, seen);
        indexNodes(cur.args, cur, seen);
        cur = cur.else;
      }
    }
  }
}

intercept('node', 'Call', function* metadataScope(call, env, next) {
  ensureRuleIndex(env?.ctx?.program);
  const prev = activeRule;
  activeRule = nodeToRule.get(call);
  try {
    yield* next();
  } finally {
    activeRule = prev;
  }
});

function active(bctx) {
  const rule = activeRule;
  if (rule === undefined) {
    throw regoError(CODES.evalBuiltin,
      `${bctx.name}: the ${bctx.name} function must only be called within the scope of a rule`);
  }
  const program = bctx?.ctx?.program;
  const at = locate(program, rule);
  if (at === null) return null;
  return { rule, program, ...at };
}

function ruleAnnotations(rule) {
  return (rule.annotations ?? []).filter((a) => a.scope === 'rule');
}

function metadataRule(_args, bctx) {
  const at = active(bctx);
  if (at === null) return undefined;
  const anns = ruleAnnotations(at.rule);
  return anns.length > 0 ? annotationObject(anns[0]) : EMPTY_OBJECT;
}

function metadataChain(_args, bctx) {
  const at = active(bctx);
  if (at === null) return undefined;
  const links = [];
  const path = arrayOf(at.docPath.map(segmentText));
  const anns = ruleAnnotations(at.rule);
  if (anns.length === 0) links.push(objectOf([['path', path]]));
  for (const ann of [...anns].reverse()) {
    links.push(objectOf([['annotations', annotationObject(ann)], ['path', path]]));
  }
  const records = at.program?.annotations ?? [];
  const add = (rec, recPath) => {
    links.push(objectOf([
      ['annotations', annotationObject(rec.annotation)],
      ['path', arrayOf(recPath.map(segmentText))],
    ]));
  };
  for (const rec of records) {
    if (rec.scope === 'document' && samePath(rec.docPath, at.docPath)) add(rec, rec.docPath);
  }
  for (const rec of records) {
    if (rec.scope === 'package' && samePath(rec.pkgPath, at.pkgPath)) add(rec, rec.pkgPath);
  }
  for (let len = at.pkgPath.length; len >= 1; len -= 1) {
    const prefix = at.pkgPath.slice(0, len);
    for (const rec of records) {
      if (rec.scope === 'subpackages' && samePath(rec.pkgPath, prefix)) add(rec, rec.pkgPath);
    }
  }
  return arrayOf(links);
}

defineBuiltin('rego.metadata.rule', { fn: metadataRule });
defineBuiltin('rego.metadata.chain', { fn: metadataChain });
