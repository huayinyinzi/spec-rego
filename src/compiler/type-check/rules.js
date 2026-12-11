// Rule-set and program-level type inference for L035-type-check.

import { keyOf } from '../../core/value.js';
import { checkBody, checkTerm } from './checker.js';
import { headGroundPrefix, lookupTreeNode } from './format.js';
import {
  ANY, BOOLEAN,
  funcOfType, objectOfType, setOfType, unionTypes,
} from './lattice.js';
import { matchPatternType } from './unify.js';

function checkSingleCompleteRule(rule, state) {
  const env = new Map();
  checkBody(rule.body, env, state);
  let t = rule.value === null ? BOOLEAN : (checkTerm(rule.value, env, state) ?? ANY);
  if (rule.else) t = unionTypes(t, checkSingleCompleteRule(rule.else, state));
  return t;
}

function checkCompleteRuleSet(rs, state) {
  let acc = null;
  for (const rule of rs.rules) acc = unionTypes(acc, checkSingleCompleteRule(rule, state));
  if (rs.default) acc = unionTypes(acc, checkSingleCompleteRule(rs.default, state));
  return acc ?? ANY;
}

function checkedKeyType(rule, state) {
  const env = new Map();
  checkBody(rule.body, env, state);
  return [env, rule.key ? (checkTerm(rule.key, env, state) ?? ANY) : ANY];
}

function checkPartialSetRuleSet(rs, state) {
  let acc = null;
  // L009-partial-set's prepare wraps the definitions into the first rule's key node.
  const definitions = rs.rules[0]?.key?.rules ?? rs.rules;
  for (const rule of definitions) {
    const [, kt] = checkedKeyType(rule, state);
    acc = unionTypes(acc, kt);
  }
  return setOfType(acc ?? ANY);
}

function checkPartialObjectRuleSet(rs, node, state) {
  const staticMap = new Map();
  let dynKey = null;
  let dynVal = null;
  for (const rule of rs.rules) {
    const [env, kt] = checkedKeyType(rule, state);
    const vt = rule.value === null ? BOOLEAN : (checkTerm(rule.value, env, state) ?? ANY);
    if (rule.key?.kind === 'Scalar') {
      const id = keyOf(rule.key.value);
      const prev = staticMap.get(id);
      staticMap.set(id, { key: rule.key.value, type: prev ? unionTypes(prev.type, vt) : vt });
    } else {
      dynKey = unionTypes(dynKey, kt);
      dynVal = unionTypes(dynVal, vt);
    }
  }
  for (const child of node.children.values()) {
    if (child.rules?.kind === 'function') continue;
    const ct = state.typeOfTreeNode(child);
    const id = keyOf(child.key);
    const prev = staticMap.get(id);
    staticMap.set(id, { key: child.key, type: prev ? unionTypes(prev.type, ct) : ct });
  }
  return objectOfType(staticMap, dynKey ? { key: dynKey, value: dynVal } : null);
}

function checkRefRuleSet(rs, state) {
  for (const rule of rs.rules) {
    const env = new Map();
    checkBody(rule.body, env, state);
    for (const seg of rule.ref.path) checkTerm(seg, env, state);
    if (rule.key) checkTerm(rule.key, env, state);
    if (rule.value) checkTerm(rule.value, env, state);
  }
  return ANY;
}

function checkSingleFunctionRule(rule, state) {
  const env = new Map();
  const args = rule.args ?? [];
  for (const a of args) matchPatternType(a, ANY, env, state);
  checkBody(rule.body, env, state);
  const res = rule.value === null ? BOOLEAN : (checkTerm(rule.value, env, state) ?? ANY);
  const argTypes = args.map((a) => checkTerm(a, env, state) ?? ANY);
  if (rule.else) {
    const elseType = checkSingleFunctionRule(rule.else, state);
    const mergedArgs = argTypes.map((t, i) => unionTypes(t, elseType.args[i]));
    return funcOfType(mergedArgs, unionTypes(res, elseType.result));
  }
  return funcOfType(argTypes, res);
}

function checkFunctionRuleSet(rs, state) {
  const arity = rs.rules[0]?.args?.length ?? rs.default?.args?.length ?? 0;
  const argAcc = Array(arity).fill(null);
  let resAcc = null;
  const all = rs.default ? [...rs.rules, rs.default] : rs.rules;
  for (const rule of all) {
    const ft = checkSingleFunctionRule(rule, state);
    for (let i = 0; i < arity; i += 1) argAcc[i] = unionTypes(argAcc[i], ft.args[i]);
    resAcc = unionTypes(resAcc, ft.result);
  }
  return funcOfType(argAcc.map((t) => t ?? ANY), resAcc ?? ANY);
}

function createState(tree) {
  const nodeCache = new Map();
  const fnCache = new Map();
  const inProgress = new Set();

  const state = {
    tree,
    errors: [],
    inQuery: false,
    checkTerm,

    typeOfTreeNode(node) {
      if (nodeCache.has(node)) return nodeCache.get(node);
      if (inProgress.has(node)) return ANY;
      inProgress.add(node);
      let t;
      if (node.rules !== null) {
        const rs = node.rules;
        if (rs.kind === 'complete') t = checkCompleteRuleSet(rs, state);
        else if (rs.kind === 'set') t = checkPartialSetRuleSet(rs, state);
        else if (rs.kind === 'object') t = checkPartialObjectRuleSet(rs, node, state);
        else if (rs.kind === 'ref') t = checkRefRuleSet(rs, state);
        else t = ANY;
      } else {
        const staticMap = new Map();
        for (const child of node.children.values()) {
          if (child.rules?.kind === 'function') continue;
          staticMap.set(keyOf(child.key), { key: child.key, type: state.typeOfTreeNode(child) });
        }
        t = objectOfType(staticMap, { key: ANY, value: ANY });
      }
      inProgress.delete(node);
      nodeCache.set(node, t);
      return t;
    },

    typeOfFunction(path) {
      const node = lookupTreeNode(tree, path);
      if (!node || !node.rules || node.rules.kind !== 'function') return funcOfType([], ANY);
      if (fnCache.has(node)) return fnCache.get(node);
      if (inProgress.has(node)) {
        const arity = node.rules.rules[0]?.args?.length ?? node.rules.default?.args?.length ?? 0;
        return funcOfType(Array(arity).fill(ANY), ANY);
      }
      inProgress.add(node);
      const ft = checkFunctionRuleSet(node.rules, state);
      inProgress.delete(node);
      fnCache.set(node, ft);
      return ft;
    },
  };
  return state;
}

/** Type-check all rules (in file-name, then source order) and the query; return all rego_type_errors. */
export function runCheckTypes(ordered, tree, query) {
  const state = createState(tree);
  for (const mod of ordered) {
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      const fullPath = [...pkgPath, ...headGroundPrefix(rule.ref)];
      const node = lookupTreeNode(tree, fullPath);
      if (!node || !node.rules) continue;
      if (node.rules.kind === 'function') state.typeOfFunction(fullPath);
      else state.typeOfTreeNode(node);
    }
  }
  state.inQuery = true;
  checkBody(query, new Map(), state);
  return state.errors;
}
