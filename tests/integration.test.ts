import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin } from '@opencode/plugin';
import plugin from '../src/index.js';
import { allTime, parseStatus, title } from '../gui/status-view.ts';
import type { Heartbeat } from '../src/types.js';

test('server plugin delivers a completed model step to a loopback Wakapi endpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wakacode-e2e-'));
  const original = { home: process.env.WAKATIME_HOME, key: process.env.WAKATIME_API_KEY };
  const requests: { path?: string; auth?: string; body: Heartbeat[] }[] = [];
  const reads: string[] = [];
  const api = createServer(async (req, res) => {
    if (req.method === 'GET') {
      reads.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { total_seconds: 900000, projects: [
        { name: 'another', total_seconds: 540000 }, { name: 'example', total_seconds: 360000 },
      ] } }));
      return;
    }
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as Heartbeat[];
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ responses: body.map(() => [{ data: null }, 201]) }));
  });
  const key = Symbol.for('opencode.resolved-models.v1');
  const registry = new Map([[JSON.stringify(['router', dir, null]), new Set([(step: {sessionID: string; messageID: string; eventID: string}) =>
    step.sessionID === 'ses_mock' && step.messageID === 'assistant-1' && step.eventID === 'evt3' ? { model: 'gpt-6.2-sol', provider: 'upstream' } : undefined])]]);
  const globals = globalThis as typeof globalThis & { [key]?: typeof registry };
  const previous = globals[key]; globals[key] = registry;
  let cleanup: Plugin.Cleanup | void = undefined;
  try {
    await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
    const address = api.address();
    assert.ok(address && typeof address !== 'string');
    process.env.WAKATIME_HOME = dir;
    delete process.env.WAKATIME_API_KEY;
    await writeFile(join(dir, '.wakatime.cfg'), `[settings]\napi_key = mock-key\napi_url = http://127.0.0.1:${address.port}/api\n`);
    await writeFile(join(dir, '.wakatime-project'), 'example\nmain\n');
    const location = { directory: dir };
    const model = { providerID: 'router', id: 'combo' };
    const sessionID = 'ses_mock';
    const turn = { sessionID, assistantMessageID: 'assistant-1' };
    let done!: () => void;
    const seen = new Promise<void>(resolve => { done = resolve; });
    let status!: () => Promise<import('../src/status.js').Status>;
    const ctx = {
      location,
      app: { version: '2.6.6' },
      session: {
        get: async () => ({ id: sessionID, location, model }),
      },
      rpc: { register: async (_: unknown, handlers: { status: typeof status }) => {
        status = handlers.status;
        return { dispose: async () => {} };
      } },
      event: { async *subscribe({ signal }: { signal: AbortSignal }) {
        const now = Date.now();
        yield { id: 'evt1', created: now, location, type: 'session.execution.started', data: { sessionID } };
        yield { id: 'evt2', created: now + 3, location, type: 'session.step.started', data: { ...turn, model, started: now, agent: 'build' } };
        yield { id: 'evt3', created: now + 4, location, type: 'session.step.ended', data: { ...turn, finish: 'stop', cost: 0, tokens: { input: 23, output: 7, reasoning: 3, cache: { read: 8, write: 4 } } } };
        yield { id: 'evt4', created: now + 5, location, type: 'session.execution.succeeded', data: { sessionID } };
        done();
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      } },
    } as unknown as Plugin.Context;
    cleanup = await plugin.setup(ctx);
    assert.ok(cleanup);
    await Promise.race([seen, new Promise((_, reject) => setTimeout(() => reject(new Error('No events consumed')), 3000).unref())]);
    let snapshot = await status();
    const deadline = Date.now() + 3000;
    while (snapshot.allTimeState === 'loading' && Date.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve));
      snapshot = await status();
    }
    assert.equal(snapshot.project, 'example');
    assert.equal(snapshot.allTimeSeconds, 360000);
    assert.equal(snapshot.allTimeState, 'ready');
    const display = parseStatus(snapshot);
    assert.ok(display);
    assert.equal(allTime(display), '100h 0m');
    assert.match(title(display, false), /100h 0m/);
    assert.deepEqual(snapshot.models, [{ name: 'gpt-6.2-sol', provider: 'upstream', steps: 1 }]);
    assert.doesNotMatch(JSON.stringify(snapshot), /tokens|mock-key/i);
    assert.ok(reads.some(path => path.includes('/stats/today') || path.includes('/status_bar/today') || path.includes('/stats')));
    await cleanup();
    cleanup = undefined;
    assert.ok(requests.length > 0);
    for (const req of requests) {
      assert.equal(req.path, '/api/users/current/heartbeats.bulk');
      assert.equal(req.auth, `Basic ${Buffer.from('mock-key').toString('base64')}`);
      assert.ok(req.body.length <= 25);
    }
    const usage = requests.flatMap(r => r.body).filter(h => h.ai_input_tokens);
    assert.equal(usage.length, 1);
    assert.equal(usage[0]?.ai_input_tokens, 27);
    assert.equal(usage[0]?.ai_cached_input_tokens, 8);
    assert.equal(usage[0]?.ai_output_tokens, 10);
    assert.equal(usage[0]?.project, 'example');
    assert.equal(usage[0]?.ai_model, 'gpt-6.2-sol');
    assert.match(usage[0]?.user_agent ?? '', /gpt\/6\.2-sol/);
    assert.ok(!('provider' in (usage[0] ?? {})) && !('modelProvider' in (usage[0] ?? {})));
    assert.doesNotMatch(JSON.stringify(requests), /upstream/);
  } finally {
    if (previous) globals[key] = previous; else delete globals[key];
    await cleanup?.();
    await new Promise<void>(resolve => api.close(() => resolve()));
    if (original.home === undefined) delete process.env.WAKATIME_HOME; else process.env.WAKATIME_HOME = original.home;
    if (original.key === undefined) delete process.env.WAKATIME_API_KEY; else process.env.WAKATIME_API_KEY = original.key;
    await rm(dir, { recursive: true, force: true });
  }
});

test('background coding time syncs on the first timer tick after listener handoff without a UI', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = await mkdtemp(join(tmpdir(), 'wakacode-job-'));
  const location = { directory: dir };
  const sessionID = 'ses_background';
  const started = Date.now() - 65_000;
  const sent: Heartbeat[] = [];
  const api = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: { projects: [] } }));
    let text = '';
    for await (const chunk of req) text += chunk;
    const batch = JSON.parse(text) as Heartbeat[];
    sent.push(...batch);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ responses: batch.map(() => [{}, 201]) }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => api.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = api.address();
  assert.ok(address && typeof address !== 'string');
  let status!: () => Promise<import('../src/status.js').Status>;
  let consumed!: () => void;
  const ready = new Promise<void>(resolve => { consumed = resolve; });
  const host = (first: boolean) => ({
    app: { version: '2.6.6' }, location,
    options: { api_key: 'mock', api_url: `http://127.0.0.1:${address.port}/api`, offline: false, heartbeat_frequency: 1 },
    session: { get: async () => ({ id: sessionID, location }) },
    rpc: { register: async (_: unknown, handlers: { status: typeof status }) => {
      status = handlers.status;
      return { dispose: async () => {} };
    } },
    event: { async *subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
      if (first && types.includes('experimental.job.updated')) {
        yield { id: 'job-start', created: started, location, type: 'experimental.job.updated', data: {
          info: { kind: 'shell', id: 'job', shellID: 'shell', sessionID, status: 'running', time: { started }, command: 'private' },
        } };
        consumed();
      }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } },
  }) as unknown as Plugin.Context;
  const first = await plugin.setup(host(true));
  assert.ok(first);
  const second = await plugin.setup(host(false));
  assert.ok(second);
  try {
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('No job consumed')), 3000).unref())]);
    await first();
    t.mock.timers.tick(5000);
    const deadline = Date.now() + 3000;
    while (sent.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(sent.map(h => [h.ai_session, h.category]), [[sessionID, 'ai coding'], [sessionID, 'ai coding']]);
    assert.ok(sent[1]!.time - sent[0]!.time >= 60);
    assert.doesNotMatch(JSON.stringify(sent), /private/);
    let snapshot = await status();
    while (snapshot.pending && Date.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve));
      snapshot = await status();
    }
    assert.equal(snapshot.delivery, 'synced');
    assert.equal(snapshot.pending, 0);
    assert.ok(snapshot.lastSync);
  } finally {
    await first();
    await second();
  }
});
