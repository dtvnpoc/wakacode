import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStatus } from '../src/status.js';
import { openOutbox } from '../src/outbox.js';
import type { Heartbeat } from '../src/types.js';
const config = { apiKey: 'secret-key', apiUrl: 'https://example.invalid/api', offline: false };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const hb: Heartbeat = { entity: 'x', type: 'app', category: 'ai coding', time: 1, user_agent: 'test', project: 'alpha', ai_model: 'vendor/model', ai_input_tokens: 5 };
test('project totals and model steps are scoped, coalesced, and contain no tokens or secrets', async () => {
  let calls = 0; let authorization = '';
  const status = createStatus(async (_input, init) => { calls++; authorization = new Headers(init?.headers).get('authorization')!; return new Response(JSON.stringify({ data: { projects: [{ name: 'alpha', total_seconds: 12.5 }, { name: 'beta', total_seconds: 9 }] } })); });
  status.configure(config); status.record(hb); status.record(hb); status.record({ ...hb, project: 'beta', ai_model: 'other' });
  const ordinary = { ...hb }; delete ordinary.ai_input_tokens; status.record(ordinary);
  assert.equal(status.snapshot('alpha').allTimeState, 'loading'); status.snapshot('beta'); await tick();
  const result = status.snapshot('alpha'); assert.equal(result.allTimeSeconds, 12.5); assert.deepEqual(result.models, [{ name: 'vendor/model', steps: 2 }]);
  assert.equal(status.snapshot('beta').allTimeSeconds, 9); assert.equal(status.snapshot('missing').allTimeSeconds, 0);
  assert.equal(status.snapshot(null).allTimeState, 'unavailable'); assert.equal(calls, 1);
  assert.equal(authorization, `Basic ${Buffer.from(config.apiKey).toString('base64')}`);
  assert.ok(!JSON.stringify(result).includes('secret-key')); assert.ok(!JSON.stringify(result).includes('Tokens'));
});
test('rejects aggregate-only data and never leaks', async () => {
  let calls = 0; const status = createStatus(async () => { calls++; return calls === 1 ? new Response(JSON.stringify({ data: { grand_total: { total_seconds: 42 } } })) : new Response('secret-key', { status: 401 }); });
  status.configure(config); status.snapshot('alpha'); await tick(); const result = status.snapshot('alpha');
  assert.equal(result.allTimeState, 'unavailable'); assert.equal(result.allTimeSeconds, null); assert.equal(calls, 1); assert.ok(!JSON.stringify(result).includes('secret-key'));
});
test('reconfigure aborts old request without fallback or stale result', async () => {
  let calls = 0; let oldSignal: AbortSignal | undefined; let release!: (response: Response) => void;
  const status = createStatus(async (_url, init) => { calls++; oldSignal = init?.signal ?? undefined; return new Promise<Response>(resolve => { release = resolve; }); });
  status.configure(config); status.snapshot('alpha'); status.configure(); assert.equal(oldSignal?.aborted, true);
  release(new Response(JSON.stringify({ data: { projects: [{ name: 'alpha', total_seconds: 10 }] } }))); await tick();
  assert.equal(calls, 1); assert.equal(status.snapshot('alpha').allTimeState, 'unavailable');
});
test('outbox boolean seam and all drops do not report synced', async () => {
  const box = await openOutbox(config, () => {}, { fetch: async () => new Response(JSON.stringify({ responses: [[{}, 400]] })) });
  const entry = { id: 'same', heartbeat: hb };
  assert.deepEqual(await Promise.all([box.enqueue(entry), box.enqueue(entry)]), [true, false]); await box.flush();
  assert.equal(box.status!().delivery, 'idle'); assert.equal(box.status!().lastSync, null); assert.equal(await box.enqueue(entry), false); await box.close();
});

test('WakaTime requests and caches each project independently without account totals', async () => {
  const urls: URL[] = [];
  const status = createStatus(async input => {
    const url = new URL(String(input)); urls.push(url);
    const project = url.searchParams.get('project');
    return new Response(JSON.stringify({ data: project === 'missing' ? {} : { total_seconds: project === 'alpha' ? 120 : 45 } }));
  });
  status.configure({ ...config, apiUrl: 'https://api.wakatime.com/api/v1' });
  status.snapshot('alpha'); status.snapshot('alpha'); status.snapshot('beta'); status.snapshot('missing'); await tick();
  assert.equal(status.snapshot('alpha').allTimeSeconds, 120);
  assert.equal(status.snapshot('beta').allTimeSeconds, 45);
  assert.equal(status.snapshot('missing').allTimeSeconds, null);
  assert.equal(status.snapshot('missing').allTimeState, 'unavailable');
  assert.equal(urls.length, 3);
  assert.ok(urls.every(url => url.pathname === '/api/v1/users/current/all_time_since_today' && url.searchParams.has('project')));
});
test('Wakapi uses only all-time project list and rejects pending responses', async () => {
  const urls: string[] = [];
  const status = createStatus(async input => { urls.push(String(input)); return new Response(JSON.stringify({ data: { total_seconds: 1234, projects: [{ name: 'alpha', total_seconds: 5 }] } }), { status: 202 }); });
  status.configure(config); status.snapshot('alpha'); await tick();
  assert.equal(status.snapshot('alpha').allTimeSeconds, null);
  assert.equal(status.snapshot('alpha').allTimeState, 'unavailable');
  assert.deepEqual(urls, ['https://example.invalid/api/v1/users/current/stats/all_time']);
});

test('same model from different providers ranks separately; unsafe or secret providers lose only the label', () => {
  const status = createStatus(async () => new Response('{}', { status: 500 })); status.configure(config);
  status.record(hb, 'openai'); status.record(hb, 'openai'); status.record(hb, 'azure');
  status.record(hb); status.record(hb, 'https://private.invalid'); status.record(hb, 'secret-key');
  assert.deepEqual(status.snapshot('alpha').models, [
    { name: 'vendor/model', steps: 3 },
    { name: 'vendor/model', provider: 'openai', steps: 2 },
    { name: 'vendor/model', provider: 'azure', steps: 1 },
  ]);
});
