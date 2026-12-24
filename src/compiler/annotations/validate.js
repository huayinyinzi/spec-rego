// Annotation schema, scope, and placement validation for L095-annotations.
// OPA v1.23.0 is permissive here (black-box verified): unknown fields are
// dropped, scalars coerce to strings, only structural mismatches error.

import { CODES } from '../../core/errors.js';
import { isNumber } from '../../core/value.js';

const KNOWN_KEYS = new Set([
  'scope', 'title', 'description', 'authors', 'organizations',
  'related_resources', 'schemas', 'entrypoint', 'labels', 'compile', 'custom',
]);
const ALLOWED_SCOPES = new Set(['rule', 'document', 'package', 'subpackages']);
// Plain true/false already parse as booleans; quoted "true" is a string and
// OPA rejects it, while y/yes/n/no/on/off strings decode into bool.
const YAML_BOOLS = new Map([
  ['y', true], ['yes', true], ['n', false], ['no', false],
  ['on', true], ['off', false],
]);

function isPlainObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !isNumber(v);
}

function failParse(message) {
  return { code: CODES.parse, message };
}

// Scalar -> string coercion as OPA's YAML decode into string fields does;
// null means absent, undefined means structural mismatch.
function coerceString(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return String(v);
  if (isNumber(v)) return v.text;
  return undefined;
}

function isRefText(s, prefixes) {
  if (typeof s !== 'string' || s.length === 0) return false;
  return prefixes.some((p) => s === p || s.startsWith(`${p}.`) || s.startsWith(`${p}[`));
}

function validUrlRef(s) {
  if (s.startsWith('://')) return false;
  return !/%(?![0-9a-fA-F]{2})/.test(s);
}

function parseAuthorString(item) {
  const trimmed = item.trim();
  if (trimmed === '') return null;
  const m = /^(?:(.*?)\s*)?<([^<>]*)>$/.exec(trimmed);
  if (m) {
    const out = {};
    if (m[1]) out.name = m[1].trim();
    if (m[2]) out.email = m[2].trim();
    if (out.name || out.email) return out;
    return null;
  }
  return { name: trimmed };
}

function validateAuthors(val, raw) {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return failParse('authors must be an array');
  const out = [];
  for (const item of val) {
    if (typeof item === 'string') {
      const author = parseAuthorString(item);
      if (author === null) return failParse('invalid author definition: author is an empty string');
      out.push(author);
    } else if (isPlainObj(item)) {
      const author = {};
      if (typeof item.name === 'string' && item.name !== '') author.name = item.name;
      if (typeof item.email === 'string' && item.email !== '') author.email = item.email;
      if (!author.name && !author.email) {
        return failParse("invalid author definition: 'name' and/or 'email' values required in object");
      }
      out.push(author);
    } else {
      return failParse('invalid author definition: invalid value type, must be string or map');
    }
  }
  raw.authors = out;
  return null;
}

function validateRelated(val, raw) {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return failParse('related_resources must be an array');
  const out = [];
  for (const item of val) {
    if (typeof item === 'string') {
      if (!validUrlRef(item)) return failParse(`invalid related-resource definition ${item}`);
      out.push({ ref: item });
    } else if (isPlainObj(item)) {
      if (typeof item.ref !== 'string' || item.ref === '') {
        return failParse("invalid related-resource definition: 'ref' value required in object");
      }
      if (!validUrlRef(item.ref)) return failParse(`invalid related-resource definition ${item.ref}`);
      const entry = { ref: item.ref };
      const desc = coerceString(item.description);
      if (desc) entry.description = desc;
      out.push(entry);
    } else {
      return failParse('invalid related-resource definition: invalid value type, must be string or map');
    }
  }
  raw.related_resources = out;
  return null;
}

function validateSchemas(val) {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return failParse('schemas must be an array');
  for (const item of val) {
    if (!isPlainObj(item)) return failParse('schemas entry must be an object');
    const keys = Object.keys(item);
    if (keys.length === 0) return failParse('invalid document reference');
    for (const [idx, path] of keys.entries()) {
      if (!isRefText(path, ['input', 'data'])) return failParse('invalid document reference');
      const v = item[path];
      if (typeof v === 'string') {
        if (idx === 0 && !isRefText(v, ['schema'])) return failParse('invalid schema reference');
      } else if (!isPlainObj(v)) {
        return failParse(`invalid schema declaration for path ${JSON.stringify(path)}`);
      }
    }
  }
  return null;
}

function validateCompile(val) {
  if (val === null || val === undefined) return null;
  if (!isPlainObj(val)) return failParse('compile annotation must be an object');
  if (Array.isArray(val.unknowns)) {
    for (const u of val.unknowns) {
      if (typeof u === 'string' && !isRefText(u, ['input', 'data'])) {
        return failParse(`invalid unknowns element ${JSON.stringify(u)}: expected ref but got ${u}`);
      }
    }
  }
  if (typeof val.mask_rule === 'string' && (val.mask_rule.trim() === '' || /[\s;]/.test(val.mask_rule.trim()))) {
    return failParse(`invalid mask_rule annotation ${JSON.stringify(val.mask_rule)}: expected exactly one term`);
  }
  return null;
}

function validateOrganizations(val, raw) {
  if (val === null || val === undefined) return null;
  if (!Array.isArray(val)) return failParse('organizations must be an array');
  const out = [];
  for (const item of val) {
    const s = coerceString(item);
    if (s === undefined) return failParse('organization must be a string');
    out.push(s ?? '');
  }
  raw.organizations = out;
  return null;
}

function validateMapField(val, name) {
  if (val === null || val === undefined) return null;
  return isPlainObj(val) ? null : failParse(`${name} must be an object`);
}

function normalizeFields(raw) {
  for (const k of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(k)) delete raw[k];
  }
  for (const k of ['title', 'description']) {
    if (k in raw) {
      const s = coerceString(raw[k]);
      if (s === undefined) return failParse(`${k} must be a string`);
      if (s === null) delete raw[k];
      else raw[k] = s;
    }
  }
  if ('entrypoint' in raw && raw.entrypoint !== null && raw.entrypoint !== undefined) {
    const v = raw.entrypoint;
    if (typeof v === 'boolean') { /* keep */ } else if (typeof v === 'string' && YAML_BOOLS.has(v.toLowerCase())) {
      raw.entrypoint = YAML_BOOLS.get(v.toLowerCase());
    } else {
      return failParse('entrypoint must be a boolean');
    }
  }
  return validateAuthors(raw.authors, raw)
    ?? validateRelated(raw.related_resources, raw)
    ?? validateSchemas(raw.schemas)
    ?? validateCompile(raw.compile)
    ?? validateOrganizations(raw.organizations, raw)
    ?? validateMapField(raw.labels, 'labels')
    ?? validateMapField(raw.custom, 'custom');
}

export function validateAnnotation(raw, targetKind) {
  const fieldErr = normalizeFields(raw);
  if (fieldErr !== null) return { error: fieldErr };
  if (targetKind === 'import') {
    return { error: failParse("invalid annotation scope 'import'. Use one of 'rule', 'document', 'package', or 'subpackages'") };
  }
  if (targetKind === 'eof') {
    return { error: failParse("invalid annotation scope ''. Use one of 'rule', 'document', 'package', or 'subpackages'") };
  }
  let scope = coerceString(raw.scope);
  if (scope === undefined) return { error: failParse('scope must be a string') };
  if (scope === '') scope = null;
  if (scope !== null && !ALLOWED_SCOPES.has(scope)) {
    return { error: failParse(`invalid annotation scope '${scope}'. Use one of 'rule', 'document', 'package', or 'subpackages'`) };
  }
  if (targetKind === 'package') {
    scope = scope ?? 'package';
    if (scope !== 'package' && scope !== 'subpackages') {
      return { error: failParse(`annotation scope '${scope}' must be applied to rule (have package)`) };
    }
  } else {
    scope = scope ?? (raw.entrypoint === true ? 'document' : 'rule');
    if (scope !== 'rule' && scope !== 'document') {
      return { error: failParse(`annotation scope '${scope}' must be applied to package (have rule)`) };
    }
  }
  if (raw.entrypoint === true && scope !== 'document' && scope !== 'package') {
    return { error: failParse(`annotation entrypoint applied to non-document or package scope '${scope}'`) };
  }
  return { scope, error: null };
}
