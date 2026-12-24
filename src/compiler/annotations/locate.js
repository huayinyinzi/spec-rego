// Line-location and METADATA comment-block extraction for L095-annotations.

function countNewlines(text, end = text.length) {
  let n = 0;
  for (let i = 0; i < end; i++) {
    const ch = text[i];
    if (ch === '\n') n += 1;
    else if (ch === '\r' && text[i + 1] !== '\n') n += 1;
  }
  return n;
}

function skipWsAndComments(text, start) {
  let pos = start;
  const len = text.length;
  while (pos < len) {
    const ch = text[pos];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pos += 1;
    } else if (ch === '#') {
      while (pos < len && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function collectInternalComments(text, start, end) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const ch = text[pos];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pos += 1;
    } else if (ch === '#') {
      const s = pos;
      while (pos < end && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
      out.push({ text: text.slice(s, pos), offset: s });
    } else {
      break;
    }
  }
  return out;
}

function inferPkgLineNoRules(mod, spans) {
  const text = mod.text;
  const internal = [];
  let prevEnd = mod.package.text.length;
  for (const sp of spans) {
    internal.push(...collectInternalComments(text, prevEnd, sp.startOffset));
    prevEnd = sp.endOffset;
  }
  for (const ic of internal) {
    const match = (mod.comments ?? []).find((c) => c.text === ic.text);
    if (match !== undefined) return match.line - countNewlines(text, ic.offset);
  }
  const comments = mod.comments ?? [];
  if (comments.length > 0 && comments[0].line === 1) return comments[comments.length - 1].line + 1;
  return 1;
}

export function locateStatements(mod) {
  const text = mod.text ?? '';
  let pos = mod.package.text.length;
  const spans = [];
  for (const imp of mod.imports ?? []) {
    pos = skipWsAndComments(text, pos);
    const startOffset = pos;
    pos += imp.text.length;
    spans.push({ startOffset, endOffset: pos });
  }
  let pkgLine;
  if (mod.rules.length > 0) {
    const rule0Offset = skipWsAndComments(text, pos);
    pkgLine = mod.rules[0].line - countNewlines(text, rule0Offset);
  } else {
    pkgLine = inferPkgLineNoRules(mod, spans);
  }
  const importLines = spans.map((sp) => ({
    startLine: pkgLine + countNewlines(text, sp.startOffset),
    endLine: pkgLine + countNewlines(text, sp.endOffset),
  }));
  const lastStmtEndLine = pkgLine + countNewlines(text);
  return { pkgLine, importLines, lastStmtEndLine };
}

function isMetadataHeader(text) {
  if (text === '# METADATA') return true;
  if (!text.startsWith('# METADATA')) return false;
  const next = text[10];
  return next === ' ' || next === '\t';
}

function stripCommentPrefix(text) {
  const rest = text.slice(1);
  return rest.startsWith(' ') ? rest.slice(1) : rest;
}

export function extractBlocks(comments) {
  const blocks = [];
  let i = 0;
  while (i < comments.length) {
    const c = comments[i];
    if (c.col !== 1 || !isMetadataHeader(c.text)) {
      i += 1;
      continue;
    }
    const startLine = c.line;
    const lines = [];
    let prevLine = c.line;
    i += 1;
    while (i < comments.length) {
      const next = comments[i];
      if (next.col !== 1 || next.line !== prevLine + 1 || isMetadataHeader(next.text)) break;
      lines.push(stripCommentPrefix(next.text));
      prevLine = next.line;
      i += 1;
    }
    blocks.push({ startLine, endLine: prevLine, yaml: lines.join('\n') });
  }
  return blocks;
}

function findTarget(block, mod, locs) {
  if (block.endLine < locs.pkgLine) return { kind: 'package', index: 0 };
  for (let i = 0; i < locs.importLines.length; i++) {
    if (block.endLine < locs.importLines[i].startLine) return { kind: 'import', index: i };
  }
  for (let i = 0; i < mod.rules.length; i++) {
    if (block.endLine < mod.rules[i].line) return { kind: 'rule', index: i };
  }
  return { kind: 'eof', index: 0 };
}

export function assignTargets(blocks, mod, locs) {
  return blocks.map((block) => ({
    ...block,
    target: findTarget(block, mod, locs),
  }));
}
