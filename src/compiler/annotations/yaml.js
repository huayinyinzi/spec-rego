// Block YAML parser for L095-annotations METADATA blocks.

import { bareAnchor, parseFlowOrScalar, registerAnchor, resetAnchors, stripInlineComment, yamlFail } from './yaml-scalars.js';

function measureIndent(line, lineNum) {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ') i += 1;
    else if (ch === '\t') yamlFail(lineNum, 'found character that cannot start any token');
    else break;
  }
  return i;
}

function preprocessLines(yamlText) {
  const rawLines = yamlText.split('\n');
  const out = [];
  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const raw = rawLines[i];
    const indent = measureIndent(raw, lineNum);
    const stripped = stripInlineComment(raw.slice(indent));
    out.push({ lineNum, indent, raw, text: stripped, isBlank: stripped === '' });
  }
  return out;
}

function nextNonBlank(lines, idx) {
  let i = idx;
  while (i < lines.length && lines[i].isBlank) i += 1;
  return i;
}

function foldLines(lines) {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i];
    if (cur === '') out += '\n';
    else if (i === 0 || lines[i - 1] === '') out += cur;
    else out += ` ${cur}`;
  }
  return out;
}

function parseBlockHeader(header, lineNum) {
  const style = header[0];
  let chomp = 'clip';
  let explicitIndent = 0;
  for (const ch of header.slice(1)) {
    if (ch === '-') chomp = 'strip';
    else if (ch === '+') chomp = 'keep';
    else if (ch >= '1' && ch <= '9') explicitIndent = Number(ch);
    else yamlFail(lineNum, `invalid block scalar header ${JSON.stringify(header)}`);
  }
  return { style, chomp, explicitIndent };
}

function parseBlockScalar(lines, startIdx, parentIndent, header) {
  const { style, chomp, explicitIndent } = parseBlockHeader(header, lines[startIdx - 1].lineNum);
  let blockIndent = explicitIndent > 0 ? parentIndent + explicitIndent : -1;
  const collected = [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    if (line.raw.trim() === '') {
      collected.push('');
      i += 1;
      continue;
    }
    if (blockIndent === -1) {
      if (line.indent <= parentIndent) break;
      blockIndent = line.indent;
    } else if (line.indent < blockIndent) {
      break;
    }
    collected.push(line.raw.slice(blockIndent));
    i += 1;
  }
  if (chomp !== 'keep') {
    while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();
  }
  const joined = style === '>' ? foldLines(collected) : collected.join('\n');
  const val = chomp === 'strip' || collected.length === 0 ? joined : `${joined}\n`;
  return { val, next: i };
}

function splitMappingEntry(text, lineNum) {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = '';
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i += 1;
      else if (ch === "'") quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      const keyRaw = text.slice(0, i).trim();
      if (keyRaw === '') yamlFail(lineNum, 'mapping key cannot be empty');
      const key = String(parseFlowOrScalar(keyRaw, lineNum));
      return { key, valRaw: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function isSeqItem(text) {
  return text === '-' || text.startsWith('- ') || text.startsWith('-\t');
}

function parseSeq(lines, idx, baseIndent) {
  const out = [];
  let i = idx;
  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent < baseIndent) break;
    if (line.indent > baseIndent) yamlFail(line.lineNum, 'bad indentation in sequence');
    if (!isSeqItem(line.text)) break;
    const afterDash = line.text.slice(1);
    const rest = afterDash.trimStart();
    if (rest === '') {
      const ni = nextNonBlank(lines, i + 1);
      if (ni >= lines.length || lines[ni].indent <= baseIndent) {
        out.push(null);
        i = ni;
      } else {
        const sub = parseBlock(lines, ni, lines[ni].indent);
        out.push(sub.val);
        i = sub.next;
      }
    } else if (splitMappingEntry(rest, line.lineNum) !== null) {
      const virtualIndent = baseIndent + 1 + (afterDash.length - rest.length);
      const synthetic = { ...line, indent: virtualIndent, text: rest };
      const sub = parseMap([synthetic, ...lines.slice(i + 1)], 0, virtualIndent);
      out.push(sub.val);
      i += sub.next;
    } else {
      out.push(parseFlowOrScalar(rest, line.lineNum));
      i += 1;
    }
  }
  return { val: out, next: i };
}

function isBlockScalarHeader(valRaw) {
  return valRaw !== '' && (valRaw[0] === '|' || valRaw[0] === '>');
}

function parseMapValue(lines, idx, baseIndent, valRaw) {
  const line = lines[idx];
  if (isBlockScalarHeader(valRaw)) return parseBlockScalar(lines, idx + 1, baseIndent, valRaw);
  const anchor = valRaw === '' ? null : bareAnchor(valRaw);
  if (valRaw !== '' && anchor === null) return { val: parseFlowOrScalar(valRaw, line.lineNum), next: idx + 1 };
  const ni = nextNonBlank(lines, idx + 1);
  if (ni >= lines.length) return { val: null, next: ni };
  const nextLine = lines[ni];
  if (nextLine.indent < baseIndent) return { val: null, next: ni };
  if (nextLine.indent === baseIndent && isSeqItem(nextLine.text)) {
    const res = parseSeq(lines, ni, baseIndent);
    registerAnchor(anchor, res.val);
    return res;
  }
  if (nextLine.indent <= baseIndent) return { val: null, next: ni };
  const res = parseBlock(lines, ni, nextLine.indent);
  registerAnchor(anchor, res.val);
  return res;
}

function parseMap(lines, idx, baseIndent) {
  const out = Object.create(null);
  let i = idx;
  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent < baseIndent) break;
    if (line.indent > baseIndent) yamlFail(line.lineNum, 'did not find expected key');
    if (isSeqItem(line.text)) break;
    const entry = splitMappingEntry(line.text, line.lineNum);
    if (entry === null) yamlFail(line.lineNum, 'could not find expected \':\'');
    if (Object.hasOwn(out, entry.key)) yamlFail(line.lineNum, `mapping key ${JSON.stringify(entry.key)} already defined`);
    const res = parseMapValue(lines, i, baseIndent, entry.valRaw);
    out[entry.key] = res.val;
    i = res.next;
  }
  return { val: out, next: i };
}

function parseBlock(lines, idx, baseIndent) {
  const line = lines[idx];
  if (isSeqItem(line.text)) return parseSeq(lines, idx, baseIndent);
  if (splitMappingEntry(line.text, line.lineNum) !== null) return parseMap(lines, idx, baseIndent);
  return { val: parseFlowOrScalar(line.text, line.lineNum), next: idx + 1 };
}

export function parseYaml(yamlText) {
  resetAnchors();
  if (yamlText.trim() === '') return Object.create(null);
  const lines = preprocessLines(yamlText);
  const start = nextNonBlank(lines, 0);
  if (start >= lines.length) return Object.create(null);
  const first = lines[start];
  const res = parseBlock(lines, start, first.indent);
  const tail = nextNonBlank(lines, res.next);
  if (tail < lines.length) yamlFail(lines[tail].lineNum, 'did not find expected key');
  if (res.val === null) return Object.create(null);
  if (typeof res.val !== 'object' || Array.isArray(res.val)) {
    yamlFail(first.lineNum, 'cannot unmarshal into annotations mapping');
  }
  return res.val;
}
