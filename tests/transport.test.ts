import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendHeartbeats } from '../src/transport.js';
import type { RecordEntry } from '../src/types.js';
const config = { apiKey: 'secret', apiUrl: 'https://example.invalid/api/v1', machine: 'host', offline: false };
const entry = (id: string): RecordEntry => ({ id, heartbeat: { entity: 'x', type: 'app', category: 'coding', time: 1, user_agent: 'test' } });
test('bulk uses basic raw key and explicit per-item outcomes', async () => {
  const mock: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://example.invalid/api/v1/users/current/heartbeats.bulk');
    assert.equal(init?.redirect, 'manual');
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Basic ${Buffer.from('secret').toString('base64')}`);
    assert.equal(headers['X-Machine-Name'], 'host');
    assert.equal(headers['User-Agent'], 'test');
    return new Response(JSON.stringify({ responses: [[{}, 201], [{}, 400]] }), { status: 200 });
  };
  assert.deepEqual((await sendHeartbeats(config, [entry('a'), entry('b'), entry('c')], mock)).map(x => x.outcome), ['ack', 'drop', 'retry']);
});
test('endpoint errors retain records, as do malformed or absent responses', async () => {
  for (const status of [400, 401, 403, 404]) {
    const mock: typeof fetch = async () => new Response('', { status });
    assert.equal((await sendHeartbeats(config, [entry('a')], mock))[0]?.outcome, 'retry');
  }
  for (const body of ['bad json', '{}', '{"responses":[[{},401],[{},422],[{},"201"]]}']) {
    const mock: typeof fetch = async () => new Response(body);
    const outcomes = (await sendHeartbeats(config, [entry('a'), entry('b'), entry('c')], mock)).map(x => x.outcome);
    assert.deepEqual(outcomes, body.startsWith('{"responses"') ? ['retry', 'drop', 'retry'] : ['retry', 'retry', 'retry']);
  }
});
test('retry-after and unsafe endpoint', async () => {
  const mock: typeof fetch = async () => new Response('', { status: 429, headers: { 'retry-after': '3' } });
  assert.equal((await sendHeartbeats(config, [entry('a')], mock))[0]?.retryAfterMs, 3000);
  await assert.rejects(sendHeartbeats({ ...config, apiUrl: 'http://example.invalid/api' }, [entry('a')], mock));
});
