// L022-some: `some x, y`: declared locals and their scope (DESIGN.md "Leaves").

import { onAfterStage } from '../core/compile.js';
import { notImplemented } from '../core/errors.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { INFIX } from '../core/syntax.js';
import { checkSomeProgram } from './some/check.js';

const IN_POWER = INFIX.in.power;

function asDeclaredVar(p, term) {
  if (term.kind === 'Var') {
    if (p.logic.has(term.name)) p.fail(`unexpected keyword "${term.name}" in "some" declaration`);
    return term;
  }
  if (term.kind === 'Ref' && term.head.kind === 'Var' && term.path.length === 0) {
    return term.head;
  }
  p.fail('expected var in "some" declaration');
}

function handoffSomeIn(p, tok, first, second) {
  const fn = syntaxOf('literal', 'some in');
  if (fn === undefined) return notImplemented('L024-some-in');
  return fn(p, tok, first, second);
}

function parseSome(p, tok) {
  if (p.at('.') && p.adjacent()) p.fail('unexpected some keyword');
  const first = p.parseTerm(IN_POWER + 1);
  if (p.accept('in')) return handoffSomeIn(p, tok, null, first);
  if (p.at(',')) {
    const mark = p.mark();
    p.next();
    const second = p.parseTerm(IN_POWER + 1);
    if (p.accept('in')) return handoffSomeIn(p, tok, first, second);
    p.reset(mark);
  }
  const vars = [asDeclaredVar(p, first)];
  while (p.accept(',')) {
    vars.push(asDeclaredVar(p, p.parseTerm(IN_POWER + 1)));
  }
  if (p.at('in')) p.fail('unexpected "in" keyword');
  if (p.at('with') && !(p.peek(1).value === '.' && p.peek(1).start === p.peek().end)) {
    p.fail('unexpected "with" after "some" declaration');
  }
  return { kind: 'Some', text: p.text(tok), vars, negated: false, with: [] };
}

function* evalSome(_node, env) {
  yield env;
}

defineSyntax('literal', 'some', parseSome);
defineNode('Some', evalSome);
onAfterStage('imports', checkSomeProgram);
