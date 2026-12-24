// L095-annotations tests: METADATA YAML parsing, scopes, placement, and cross-module redeclaration.

import assert from 'node:assert/strict';
import test from 'node:test';
import '../src/modules.js';
import { rego } from '../src/index.js';

function evalMods(modules, query = 'data') {
  return JSON.parse(rego({ modules, query }));
}

test('parses package and rule METADATA blocks', () => {
  const mod = [
    '# METADATA',
    '# title: Authz Package',
    '# description: |',
    '#   Line 1',
    '#   Line 2',
    '# organizations:',
    '#   - Acme',
    'package test.authz',
    '',
    '# METADATA',
    '# title: Allow Rule',
    '# authors:',
    '#   - Jane Doe <jane@example.com>',
    '# related_resources:',
    '#   - https://example.com',
    '#   - ref: https://example.com/doc',
    '#     description: Spec',
    '# schemas:',
    '#   - input: schema.input',
    '#   - input.x: {type: number}',
    '# labels:',
    '#   env: prod',
    '# compile:',
    '#   unknowns: [input.user]',
    '#   mask_rule: mask',
    '# custom:',
    '#   severity: HIGH',
    'allow := true',
  ].join('\n');
  const res = evalMods([mod], 'data.test.authz.allow');
  assert.equal(res[0].expressions[0].value, true);
});

test('ignores indented # METADATA comments', () => {
  const mod = [
    'package test',
    '  # METADATA',
    '  # unknown_key: 1',
    'allow := true',
  ].join('\n');
  const res = evalMods([mod], 'data.test.allow');
  assert.equal(res[0].expressions[0].value, true);
});

test('entrypoint implies document scope and rejects explicit scope: rule', () => {
  const ok = ['package test', '# METADATA', '# entrypoint: true', 'allow := true'].join('\n');
  assert.equal(evalMods([ok], 'data.test.allow')[0].expressions[0].value, true);

  const bad = ['package test', '# METADATA', '# scope: rule', '# entrypoint: true', 'allow := true'].join('\n');
  assert.throws(() => evalMods([bad], 'data.test.allow'), (e) => e.code === 'rego_parse_error');
});

test('rejects invalid YAML, unknown fields, and invalid placement', () => {
  const cases = [
    ['package test', '# METADATA', '# scope: package', 'p := 1'].join('\n'),
    ['# METADATA', '# scope: rule', 'package test', 'p := 1'].join('\n'),
    ['package test', '# METADATA', '# title: Bad', 'import data.other', 'p := 1'].join('\n'),
    ['package test', 'p := 1', '# METADATA', '# title: Trailing'].join('\n'),
    ['package test', '# METADATA', '\t# title: Tab', 'p := 1'].join('\n'),
  ];
  for (const mod of cases) {
    assert.throws(() => evalMods([mod], 'data.test.p'), (e) => e.code === 'rego_parse_error');
  }
});

test('rejects redeclared package, subpackages, and document annotations', () => {
  assert.throws(
    () => evalMods([
      '# METADATA\n# scope: package\npackage p\na := 1',
      '# METADATA\n# scope: package\npackage p\nb := 2',
    ], 'data.p.a'),
    (e) => e.code === 'rego_type_error' && e.message === 'package annotation redeclared: module-0.rego:1',
  );
  assert.throws(
    () => evalMods([
      '# METADATA\n# scope: subpackages\npackage p\na := 1',
      '# METADATA\n# scope: subpackages\npackage p\nb := 2',
    ], 'data.p.a'),
    (e) => e.code === 'rego_type_error' && e.message === 'subpackages annotation redeclared: module-0.rego:1',
  );
  assert.throws(
    () => evalMods([
      'package p\n# METADATA\n# scope: document\na := 1',
      'package p\n# METADATA\n# scope: document\na := 2',
    ], 'data.p.a'),
    (e) => e.code === 'rego_type_error' && e.message === 'document annotation redeclared: module-0.rego:2',
  );
});
