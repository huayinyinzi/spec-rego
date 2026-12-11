// L021-not: Negation (`not expr`, undefined as true) (DESIGN.md "Leaves", "The parser", "Evaluation").

import { onStageError } from '../core/compile.js';
import { CODES, RegoError, regoError } from '../core/errors.js';
import { evalLiteral } from '../core/eval.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { ASSIGN, INFIX, UNIFY } from '../core/syntax.js';

function builtinRef(name) {
  return { kind: 'Ref', text: name, head: { kind: 'Var', name, text: name }, path: [] };
}

function parseNotHeadRef(p, notTok) {
  let cur = p.parseRef({ kind: 'Var', name: notTok.value, text: notTok.text });
  while (p.at('(') && p.adjacent()) {
    const fn = cur.kind === 'Ref' ? cur : { kind: 'Ref', text: cur.text, head: cur, path: [] };
    p.next();
    const args = [];
    while (!p.accept(')')) {
      args.push(p.parseTerm(0));
      if (!p.accept(',')) {
        p.expect(')');
        break;
      }
    }
    cur = { kind: 'Call', text: p.text(notTok), fn, args, target: null, infix: null };
    if ((p.at('.') || p.at('[')) && p.adjacent()) cur = { ...p.parseRef(cur), text: p.text(notTok) };
  }
  return cur;
}

function climbInfix(p, seed, startTok) {
  let lhs = seed;
  for (let tok = p.peek(); tok.type === 'punct' || tok.type === 'keyword'; tok = p.peek()) {
    const op = INFIX[tok.value];
    if (op === undefined) break;
    const handler = syntaxOf('infix', tok.value);
    if (handler !== undefined) {
      const saved = p.mark();
      try {
        lhs = handler(p, lhs, p.next());
        continue;
      } catch (err) {
        if (err?.code !== CODES.notImplemented) throw err;
        p.reset(saved);
      }
    }
    p.next();
    const rhs = p.parseTerm(op.power + 1);
    lhs = { kind: 'Call', text: p.text(startTok), fn: builtinRef(op.builtin), args: [lhs, rhs], target: null, infix: tok.value };
  }
  return lhs;
}

function finishCommaIn(p, first) {
  if (!p.at(',')) return first;
  const handler = syntaxOf('infix', 'in');
  if (handler === undefined) return first;
  const saved = p.mark();
  try {
    const combined = handler(p, first, p.next());
    if (combined !== null) return combined;
  } catch (err) {
    if (err?.code !== CODES.notImplemented) throw err;
  }
  p.reset(saved);
  return first;
}

function finishRelation(p, left, startTok) {
  if (!p.at('=') && !p.at(':=')) return left;
  const op = p.next();
  const right = p.parseTerm(0);
  const fnName = op.value === ':=' ? ASSIGN : UNIFY;
  return { kind: 'Call', text: p.text(startTok), fn: builtinRef(fnName), args: [left, right], target: null, infix: op.value };
}

function containsNotHead(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsNotHead);
  if (node.kind === 'Ref' && node.head?.kind === 'Var' && node.head.name === 'not') return true;
  return Object.values(node).some(containsNotHead);
}

function parseNot(p, notTok) {
  if (p.at('.') && p.adjacent()) {
    let term = climbInfix(p, parseNotHeadRef(p, notTok), notTok);
    term = finishRelation(p, finishCommaIn(p, term), notTok);
    return { kind: 'Expr', text: p.text(notTok), term, negated: false, with: [] };
  }
  if (p.at('not')) p.fail('unexpected not keyword');
  const exprStart = p.peek();
  let term = finishCommaIn(p, p.parseTerm(0));
  term = finishRelation(p, term, exprStart);
  if (containsNotHead(term)) p.fail('unexpected not keyword');
  if (term.kind === 'Call' && term.infix === ':=') {
    throw regoError(CODES.compile, 'cannot assign vars inside negated expression');
  }
  return { kind: 'Expr', text: p.text(notTok), term, negated: true, with: [] };
}

function* evalNot(literal, env) {
  const inner = { ...literal, negated: false };
  const errorsBefore = env.ctx.builtinErrors.length;
  const it = evalLiteral(inner, env)[Symbol.iterator]();
  let matched;
  try {
    matched = !it.next().done;
  } catch (err) {
    if (!(err instanceof RegoError) || (err.code !== CODES.evalType && err.code !== CODES.evalBuiltin)) throw err;
    env.ctx.builtinErrors.push(err);
    if (env.ctx.strict) throw err;
    return;
  } finally {
    it.return?.();
  }
  // A non-strict builtin error inside the negated expression makes the
  // negation itself undefined, not true (OPA topdown semantics).
  if (!matched && env.ctx.builtinErrors.length === errorsBefore) yield env;
}

defineSyntax('literal', 'not', parseNot);
defineNode('Not', evalNot);

// Wildcards are named _$<n> internally; OPA reports them as `_` in unsafe-variable errors.
onStageError((name, error) => {
  if (error instanceof RegoError && error.code === CODES.unsafeVar && /var _\$\d+ is unsafe/.test(error.message)) {
    throw new RegoError(error.errors.map((e) => ({
      code: e.code,
      message: e.message.replace(/var _\$\d+ is unsafe/g, 'var _ is unsafe'),
    })));
  }
  return false;
});
