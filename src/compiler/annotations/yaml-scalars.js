// YAML scalar and flow-collection parser for L095-annotations.

import { num } from '../../core/number.js';

const anchors = new Map();

export function resetAnchors() {
  anchors.clear();
}

export function registerAnchor(name, val) {
  if (name) anchors.set(name, val);
}

export function yamlFail(lineNum, message) {
  const err = new Error(`yaml: line ${lineNum}: ${message}`);
  err.yamlLine = lineNum;
  throw err;
}

export function stripInlineComment(raw) {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = '';
    } else if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") i += 1;
      else if (ch === "'") quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

const ESCAPES = {
  n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', '/': '/', b: '\b', f: '\f', '0': '\0', ' ': ' ',
};

function decodeDoubleQuoted(s, lineNum) {
  let out = '';
  let i = 1;
  while (i < s.length - 1) {
    const ch = s[i];
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    const esc = s[i + 1];
    if (esc === undefined) yamlFail(lineNum, 'unterminated escape in double-quoted string');
    if (ESCAPES[esc] !== undefined) {
      out += ESCAPES[esc];
      i += 2;
    } else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
      i += 6;
    } else {
      yamlFail(lineNum, `found unknown escape character ${esc}`);
    }
  }
  return out;
}

function parseQuoted(s, lineNum) {
  if (s[0] === '"') {
    if (s.length < 2 || s[s.length - 1] !== '"') yamlFail(lineNum, 'found unexpected end of stream');
    return decodeDoubleQuoted(s, lineNum);
  }
  if (s.length < 2 || s[s.length - 1] !== "'") yamlFail(lineNum, 'found unexpected end of stream');
  return s.slice(1, -1).replace(/''/g, "'");
}

const NUM_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

export function parseScalar(raw, lineNum) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (s[0] === '"' || s[0] === "'") return parseQuoted(s, lineNum);
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (NUM_RE.test(s)) return num(s);
  if (s[0] === '@' || s[0] === '`') {
    yamlFail(lineNum, `found character ${JSON.stringify(s[0])} that cannot start any token`);
  }
  if (s.includes(': ') || s.endsWith(':')) {
    yamlFail(lineNum, 'mapping values are not allowed in this context');
  }
  return s;
}

function skipWs(s, pos) {
  let i = pos;
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n')) i += 1;
  return i;
}

function scanFlowQuoted(s, pos, lineNum) {
  const q = s[pos];
  let i = pos + 1;
    while (i < s.length) {
    if (q === '"' && s[i] === '\\') {
      i += 2;
    } else if (q === "'" && s[i] === "'" && s[i + 1] === "'") {
      i += 2;
    } else if (s[i] === q) {
      return { val: parseQuoted(s.slice(pos, i + 1), lineNum), next: i + 1 };
    } else {
      i += 1;
    }
  }
  yamlFail(lineNum, 'found unexpected end of stream');
}

function scanFlowPlain(s, pos, stopChars, lineNum) {
  let i = pos;
  while (i < s.length && !stopChars.includes(s[i])) i += 1;
  const raw = s.slice(pos, i).trim();
  if (raw === '') yamlFail(lineNum, 'did not find expected node content');
  return { val: parseScalar(raw, lineNum), next: i };
}

function parseFlowSeq(s, pos, lineNum) {
  const out = [];
  let i = skipWs(s, pos + 1);
  if (s[i] === ']') return { val: out, next: i + 1 };
  while (i < s.length) {
    const item = parseFlowNode(s, i, ',]', lineNum);
    out.push(item.val);
    i = skipWs(s, item.next);
    if (s[i] === ',') {
      i = skipWs(s, i + 1);
      if (s[i] === ']') return { val: out, next: i + 1 };
    } else if (s[i] === ']') {
      return { val: out, next: i + 1 };
    } else {
      yamlFail(lineNum, "did not find expected ',' or ']'");
    }
  }
  yamlFail(lineNum, "did not find expected ']'");
}

function parseFlowMap(s, pos, lineNum) {
  const out = Object.create(null);
  let i = skipWs(s, pos + 1);
  if (s[i] === '}') return { val: out, next: i + 1 };
  while (i < s.length) {
    const keyRes = parseFlowNode(s, i, ':,}', lineNum);
    const key = String(keyRes.val);
    i = skipWs(s, keyRes.next);
    if (s[i] !== ':') yamlFail(lineNum, "did not find expected ':'");
    i = skipWs(s, i + 1);
    const valRes = parseFlowNode(s, i, ',}', lineNum);
    if (Object.hasOwn(out, key)) yamlFail(lineNum, `mapping key ${JSON.stringify(key)} already defined`);
    out[key] = valRes.val;
    i = skipWs(s, valRes.next);
    if (s[i] === ',') {
      i = skipWs(s, i + 1);
      if (s[i] === '}') return { val: out, next: i + 1 };
    } else if (s[i] === '}') {
      return { val: out, next: i + 1 };
    } else {
      yamlFail(lineNum, "did not find expected ',' or '}'");
    }
  }
  yamlFail(lineNum, "did not find expected '}'");
}

function applyTag(tag, val, rawText) {
  if (tag === '!!str') return typeof val === 'string' ? val : rawText;
  if ((tag === '!!int' || tag === '!!float') && typeof val === 'string') {
    return /^[+-]?[0-9][0-9._eE+-]*$/.test(val) ? num(val.replace(/_/g, '')) : val;
  }
  return val;
}

function parseFlowNode(s, pos, stopChars, lineNum) {
  let i = skipWs(s, pos);
  if (i >= s.length) yamlFail(lineNum, 'found unexpected end of stream');
  if (s[i] === '*') {
    const m = /^\*([^\s,\]}]+)/.exec(s.slice(i));
    if (!m || !anchors.has(m[1])) yamlFail(lineNum, `unknown anchor '${m ? m[1] : ''}' referenced`);
    return { val: anchors.get(m[1]), next: i + m[0].length };
  }
  let anchor = null;
  let tag = null;
  for (;;) {
    const m = /^(&[^\s,\]}]+|!!?[A-Za-z][^\s,\]}]*)\s+/.exec(s.slice(i));
    if (!m) break;
    if (m[1][0] === '&') anchor = m[1].slice(1);
    else tag = m[1];
    i = skipWs(s, i + m[0].length);
    if (i >= s.length) yamlFail(lineNum, 'found unexpected end of stream');
  }
  let res;
  if (s[i] === '[') res = parseFlowSeq(s, i, lineNum);
  else if (s[i] === '{') res = parseFlowMap(s, i, lineNum);
  else if (s[i] === '"' || s[i] === "'") res = scanFlowQuoted(s, i, lineNum);
  else res = scanFlowPlain(s, i, stopChars, lineNum);
  const rawText = s.slice(i, res.next).trim();
  const val = tag ? applyTag(tag, res.val, rawText) : res.val;
  registerAnchor(anchor, val);
  return { val, next: res.next };
}

export function parseFlowOrScalar(raw, lineNum) {
  const s = raw.trim();
  if (s[0] === '[' || s[0] === '{' || s[0] === '*' || s[0] === '&' || s[0] === '!') {
    const res = parseFlowNode(s, 0, '', lineNum);
    const rest = skipWs(s, res.next);
    if (rest !== s.length) yamlFail(lineNum, 'did not find expected key');
    return res.val;
  }
  return parseScalar(s, lineNum);
}

// A value that is only an anchor/tag (block collection follows on later lines).
export function bareAnchor(raw) {
  const m = /^(&[^\s]+|!!?[A-Za-z][^\s]*)$/.exec(raw.trim());
  return m && m[1][0] === '&' ? m[1].slice(1) : null;
}
