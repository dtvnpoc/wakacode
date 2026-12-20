import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveModel, type CompletedStep, type RouteResolver } from '../src/model-route.ts';

const key = Symbol.for('opencode.resolved-models.v1');
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Set<RouteResolver>> };
const location = { directory: '/project', workspaceID: 'workspace' };
const step: CompletedStep = {
  sessionID: 'session', messageID: 'message', eventID: 'event', model: { providerID: 'router', id: 'combo' },
  agent: 'build', started: 10, firstOutput: 20, ended: 30,
};
const scope = JSON.stringify(['router', location.directory, location.workspaceID]);

function isolated(fn: (registry: Map<string, Set<RouteResolver>>) => void) {
  const previous = globals[key];
  const registry = new Map<string, Set<RouteResolver>>();
  globals[key] = registry;
  try { fn(registry); }
  finally { if (previous === undefined) delete globals[key]; else globals[key] = previous; }
}

test('model metadata is optional and resolves only for the exact provider and workspace', () => isolated(registry => {
  assert.equal(resolveModel(location, step), undefined);
  const resolver: RouteResolver = input => {
    assert.deepEqual(input, step);
    return { model: 'actual-model', provider: 'upstream' };
  };
  registry.set(scope, new Set([resolver]));
  assert.deepEqual(resolveModel(location, step), { model: 'actual-model', provider: 'upstream' });
  assert.equal(resolveModel(undefined, step), undefined);
  assert.equal(resolveModel({ ...location, workspaceID: 'other' }, step), undefined);
  assert.equal(resolveModel({ ...location, directory: '/other' }, step), undefined);
  assert.equal(resolveModel(location, { ...step, model: { ...step.model, providerID: 'other' } }), undefined);
  registry.delete(scope);
  assert.equal(resolveModel(location, step), undefined);
}));

test('duplicate resolver ownership and provider errors fail closed', () => isolated(registry => {
  registry.set(scope, new Set([() => ({ model: 'first' }), () => ({ model: 'second' })]));
  assert.equal(resolveModel(location, step), undefined);
  registry.set(scope, new Set([() => { throw new Error('unavailable'); }]));
  assert.equal(resolveModel(location, step), undefined);
}));

test('only bounded model and provider identifiers are accepted', () => isolated(registry => {
  for (const model of ['', 'https://private.invalid', 'model\nsecret', 'x'.repeat(201)]) {
    registry.set(scope, new Set([() => ({ model })]));
    assert.equal(resolveModel(location, step), undefined);
  }
  registry.set(scope, new Set([() => ({ model: 'actual-model', provider: 'https://private.invalid' })]));
  assert.deepEqual(resolveModel(location, step), { model: 'actual-model' });
}));
