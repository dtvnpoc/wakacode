import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoutedModels } from '../src/routed-model.ts';

const model = { providerID: 'omniroute', id: 'omo-orchestrator' };
const scope = { sessionID: 'alpha', agent: 'build', model, kind: 'primary' as const };
const step = { model, agent: scope.agent, started: 10, firstOutput: 40 };
const reply = (name?: string, status = 200) => new Response(null, { status, headers: name === undefined ? {} : { 'x-omniroute-model': name } });

test('resolved model follows the completed step, even when later sessions and steps respond first', () => {
  const models = new RoutedModels(0);
  const other = { ...scope, sessionID: 'beta' };
  models.request(scope, 11);
  models.request(other, 12);
  models.response({ ...other, response: reply('claude-sonnet-4-6') }, 20);
  models.response({ ...scope, response: reply('gpt-5.4') }, 30);
  models.request(scope, 61);
  models.response({ ...scope, response: reply('gpt-5.5') }, 70);
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-5.4' });
  assert.deepEqual(models.resolve('beta', step, 55), { model: 'claude-sonnet-4-6' });
  assert.deepEqual(models.resolve('alpha', { ...step, started: 60, firstOutput: 80 }, 90), { model: 'gpt-5.5' });
  assert.deepEqual(models.resolve('alpha', step, 50), undefined);
});

test('ambiguous and invalid responses do not override the selected model', () => {
  for (const response of [reply(), reply('https://private.invalid/foo'), reply('gpt-5', 500), reply('gpt-5, claude')]) {
    const models = new RoutedModels(0);
    models.request(scope, 11);
    models.response({ ...scope, response }, 20);
    assert.deepEqual(models.resolve('alpha', step, 50), undefined);
  }
  const models = new RoutedModels(0);
  models.request(scope, 11);
  models.request(scope, 12);
  models.response({ ...scope, response: reply('gpt-5') }, 20);
  assert.deepEqual(models.resolve('alpha', step, 50), undefined);
});

test('auxiliary calls do not interfere, missing primary responses cannot be guessed', () => {
  const models = new RoutedModels(0);
  models.request(scope, 11);
  const title = { ...scope, kind: 'title' as const };
  models.request(title, 12);
  models.response({ ...title, response: reply('title-model') }, 15);
  models.response({ ...scope, response: reply('gpt-5') }, 20);
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-5' });
  assert.deepEqual(models.resolve('alpha', { ...step, started: 60, firstOutput: 90 }, 100), undefined);
});

test('reset, truncated history, overlap and timestamp collisions fail closed', () => {
  const models = new RoutedModels(0, 2);
  models.request(scope, 11);
  models.request(scope, 12);
  models.response({ ...scope, response: reply('gpt-5') }, 20);
  assert.deepEqual(models.resolve('alpha', step, 50), undefined);
  models.reset(60);
  models.request(scope, 61);
  models.response({ ...scope, response: reply('gpt-5') }, 70);
  assert.deepEqual(models.resolve('alpha', { ...step, started: 60, firstOutput: 80 }, 90), undefined);
  models.reset(100);
  models.request(scope, 111);
  models.response({ ...scope, response: reply('gpt-5') }, 120);
  const next = { ...step, started: 110, firstOutput: 130 };
  assert.deepEqual(models.resolve('alpha', next, 140), { model: 'gpt-5' });
  assert.deepEqual(models.resolve('alpha', { ...next, started: 109 }, 150), undefined);
  models.request(scope, 160);
  models.response({ ...scope, response: reply('gpt-5') }, 170);
  assert.deepEqual(models.resolve('alpha', { ...step, started: 160, firstOutput: 180 }, 190), undefined);
});

test('actual provider header is validated and only paired with a resolved model', () => {
  const route = (headers: Record<string, string>, status = 200) => {
    const models = new RoutedModels(0);
    models.request(scope, 11);
    models.response({ ...scope, response: new Response(null, { status, headers }) }, 20);
    return models.resolve('alpha', step, 50);
  };
  assert.deepEqual(route({ 'x-omniroute-model': 'gpt-5.4', 'x-omniroute-provider': 'openai' }), { model: 'gpt-5.4', provider: 'openai' });
  assert.deepEqual(route({ 'x-omniroute-model': 'gpt-5.4' }), { model: 'gpt-5.4' });
  for (const provider of ['https://private.invalid', 'open ai', 'a/b', 'sk-secret,other', 'x'.repeat(65), '-bad', '']) {
    assert.deepEqual(route({ 'x-omniroute-model': 'gpt-5.4', 'x-omniroute-provider': provider }), { model: 'gpt-5.4' });
  }
  assert.equal(route({ 'x-omniroute-provider': 'openai' }), undefined);
  assert.equal(route({ 'x-omniroute-model': 'gpt-5.4', 'x-omniroute-provider': 'openai' }, 500), undefined);
});
