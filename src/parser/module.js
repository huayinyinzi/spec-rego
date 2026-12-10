// Module, package, import and rule parsing for L003-parser.

import { LOGIC_KEYWORDS } from '../core/syntax.js';
import { parseCallArgs, parseRefSuffixes } from './expr.js';

const LOGIC_SET = new Set(LOGIC_KEYWORDS);

function parsePackage(p) {
  const kw = p.expect('package');
  const first = p.peek();
  if (first.type !== 'ident' && first.type !== 'keyword') p.fail('expected package name');
  p.next();
  const path = [{ kind: 'Scalar', value: first.value, text: first.text }];
  for (;;) {
    if (p.accept('.')) {
      const seg = p.peek();
      if (seg.type !== 'ident' && seg.type !== 'keyword') p.fail('expected package segment');
      p.next();
      path.push({ kind: 'Scalar', value: seg.value, text: seg.text });
    } else if (p.at('[') && !p.peek().nl) {
      p.next();
      const seg = p.peek();
      if (seg.type !== 'string') p.fail('package bracket segment must be string');
      p.next();
      p.expect(']');
      path.push({ kind: 'Scalar', value: seg.value, text: seg.text });
    } else {
      break;
    }
  }
  return {
    kind: 'Ref',
    text: p.text(kw),
    head: { kind: 'Var', name: 'data', text: 'data' },
    path,
  };
}

function recordLogicImport(path, logic) {
  const names = [path.head.name, ...path.path.map((s) => (s.kind === 'Scalar' ? s.value : null))];
  if (names.length === 2 && names[0] === 'rego' && names[1] === 'v2') {
    for (const w of LOGIC_KEYWORDS) logic.add(w);
  } else if (names.length === 3 && names[0] === 'future' && names[1] === 'keywords' && LOGIC_SET.has(names[2])) {
    logic.add(names[2]);
  }
}

const IMPORT_HEADS = new Set(['data', 'input', 'future', 'rego']);

function parseImport(p, logic) {
  const start = p.expect('import');
  const headTok = p.peek();
  if (headTok.type !== 'ident') p.fail('expected import path');
  if (!IMPORT_HEADS.has(headTok.value)) {
    p.fail(`unexpected import path, must begin with one of: {data, future, input, rego}, got: ${headTok.value}`);
  }
  p.next();
  const base = { kind: 'Ref', text: headTok.text, head: { kind: 'Var', name: headTok.value, text: headTok.text }, path: [] };
  const path = parseRefSuffixes(p, base, headTok, false);
  let alias = null;
  if (p.accept('as')) {
    const a = p.peek();
    if (a.type !== 'ident') p.fail('expected alias identifier');
    p.next();
    alias = a.value;
  }
  recordLogicImport(path, logic);
  return { kind: 'Import', text: p.text(start), path, alias };
}

function parseRuleHeadRef(p) {
  const start = p.peek();
  if (start.type !== 'ident' && !(start.type === 'keyword' && p.peek(1).value === '.' && !p.peek(1).nl)) {
    p.fail('expected rule name');
  }
  p.next();
  const base = { kind: 'Ref', text: start.text, head: { kind: 'Var', name: start.value, text: start.text }, path: [] };
  return parseRefSuffixes(p, base, start, false);
}

function classifyRule(ref, args, hasContains) {
  if (args !== null) return { kind: 'function', key: null };
  const path = ref.path;
  if (hasContains) {
    const allGround = path.every((s) => s.kind === 'Scalar');
    return { kind: allGround ? 'set' : 'ref', key: null };
  }
  if (path.length === 0) return { kind: 'complete', key: null };
  const last = path.length - 1;
  for (let i = 0; i < last; i++) {
    if (path[i].kind !== 'Scalar') return { kind: 'ref', key: null };
  }
  if (path[last].kind !== 'Scalar') return { kind: 'object', key: path[last] };
  return { kind: 'complete', key: null };
}

function parseRuleBody(p) {
  if (!p.accept('if')) {
    if (p.at('{')) p.fail('rule body requires "if" keyword in Rego v1');
    return { body: [], hasBody: false };
  }
  if (p.accept('{')) return { body: p.parseBody('}'), hasBody: true };
  return { body: [p.parseLiteral()], hasBody: true };
}

function parseElseChain(p, baseRule, moduleIndex) {
  if (!p.at('else')) return null;
  const start = p.next();
  let assign = false;
  let value = null;
  if (p.accept(':=')) {
    assign = true;
    value = p.parseTerm(0);
  } else if (p.accept('=')) {
    value = p.parseTerm(0);
  }
  const { body } = parseRuleBody(p);
  const elseRule = {
    kind: baseRule.kind,
    text: p.text(start),
    default: false,
    ref: baseRule.ref,
    args: baseRule.args,
    key: baseRule.key,
    value,
    assign,
    body,
    else: null,
    module: moduleIndex,
  };
  elseRule.else = parseElseChain(p, baseRule, moduleIndex);
  return elseRule;
}

function termHasForbidden(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === 'Var') return 'var';
  if (node.kind === 'Ref') return 'ref';
  if (node.kind === 'Call') return 'call';
  const kids = [];
  if (node.items) kids.push(...node.items);
  if (node.entries) for (const [k, v] of node.entries) kids.push(k, v);
  if (node.parts) kids.push(...node.parts.filter((x) => typeof x !== 'string'));
  for (const kid of kids) {
    const found = termHasForbidden(kid);
    if (found !== null) return found;
  }
  return null;
}

function parseDefaultRule(p, start, moduleIndex) {
  const ref = parseRuleHeadRef(p);
  let args = null;
  if (p.at('(') && !p.peek().nl) {
    p.next();
    args = parseCallArgs(p);
  }
  let assign = false;
  let value = null;
  if (p.accept(':=')) {
    assign = true;
    value = p.parseTerm(0);
  } else if (p.accept('=')) {
    value = p.parseTerm(0);
  }
  if (p.at('if') || p.at('{') || p.at('contains') || p.at('else')) {
    p.fail('default rule cannot have a body, contains, or else');
  }
  const forbidden = value !== null ? termHasForbidden(value) : null;
  if (forbidden !== null) p.fail(`illegal default rule (value cannot contain ${forbidden})`);
  return {
    kind: args !== null ? 'function' : 'complete',
    text: p.text(start),
    default: true,
    ref,
    args,
    key: null,
    value,
    assign,
    body: [],
    else: null,
    module: moduleIndex,
    line: start.line,
  };
}

function parseRule(p, moduleIndex) {
  const start = p.peek();
  if (p.accept('default')) return parseDefaultRule(p, start, moduleIndex);
  const ref = parseRuleHeadRef(p);
  let args = null;
  if (p.at('(') && !p.peek().nl) {
    p.next();
    args = parseCallArgs(p);
  }
  let hasContains = false;
  let key = null;
  let assign = false;
  let value = null;
  if (p.accept('contains')) {
    hasContains = true;
    key = p.parseTerm(0);
  } else if (p.accept(':=')) {
    assign = true;
    value = p.parseTerm(0);
  } else if (p.accept('=')) {
    value = p.parseTerm(0);
  }
  const classified = classifyRule(ref, args, hasContains);
  const { body, hasBody } = parseRuleBody(p);
  if (args === null && !hasContains && value === null && !hasBody) {
    p.fail('var cannot be used for rule name');
  }
  if (p.at('else') && (!hasBody || (classified.kind !== 'complete' && classified.kind !== 'function'))) {
    p.fail(
      classified.kind === 'complete' || classified.kind === 'function'
        ? 'unexpected else keyword'
        : 'else keyword cannot be used on multi-value rules',
    );
  }
  const rule = {
    kind: classified.kind,
    text: p.text(start),
    default: false,
    ref,
    args,
    key: hasContains ? key : classified.key,
    value,
    assign,
    body,
    else: null,
    module: moduleIndex,
    line: start.line,
  };
  rule.else = parseElseChain(p, rule, moduleIndex);
  return rule;
}

export function parseModuleImpl(p, moduleIndex) {
  const start = p.peek();
  const pkg = parsePackage(p);
  const imports = [];
  const rules = [];
  while (!p.at('eof')) {
    if (p.at('import')) imports.push(parseImport(p, p.logic));
    else rules.push(parseRule(p, moduleIndex));
  }
  return {
    kind: 'Module',
    text: p.text(start),
    package: pkg,
    imports,
    rules,
    logic: [...p.logic],
    comments: p.comments,
  };
}
