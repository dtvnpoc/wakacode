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

const sse = (frames: string[], headers: Record<string, string> = {}, status = 200) => {
  const enc = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } }), { status, headers: { 'content-type': 'text/event-stream', ...headers } });
};
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const drain = async (response: Response) => Buffer.from(await response.arrayBuffer());
/** Runs the hook the way the runtime does: mutable event, stream consumed afterwards. */
const stream = async (response: Response, opts: { models?: RoutedModels; read?: boolean } = {}) => {
  const models = opts.models ?? new RoutedModels(0);
  models.request(scope, 11);
  const event = { ...scope, response };
  models.response(event, 20);
  return { models, event, bytes: opts.read === false ? undefined : await drain(event.response) };
};

test('SSE fallback ignores keepalive and recovers the real model when headers are missing', async () => {
  const frames = [frame({ model: 'keepalive' }), ': comment\n\n', frame({ id: '1', model: 'gpt-6.2-sol', choices: [{ delta: { content: 'secret' } }] }), frame({ model: 'gpt-6.2-sol' }), 'data: [DONE]\n\n'];
  const { models } = await stream(sse(frames));
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-6.2-sol' });
});

test('SSE fallback also applies to alias headers and picks a trustworthy provider', async () => {
  const { models } = await stream(sse([frame({ model: 'claude-x', provider: 'anthropic' })], { 'x-omniroute-model': 'omo-orchestrator' }));
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'claude-x', provider: 'anthropic' });
  const bad = await stream(sse([frame({ model: 'claude-x', provider: 'https://private.invalid' })], { 'x-omniroute-model': 'omo-orchestrator' }));
  assert.deepEqual(bad.models.resolve('alpha', step, 50), { model: 'claude-x' });
});

test('standard protocol response/message model fields are observed', async () => {
  for (const body of [{ type: 'message_start', message: { model: 'claude-4' } }, { type: 'response.created', response: { model: 'claude-4' } }]) {
    const { models } = await stream(sse([`event: x\n${frame(body)}`]));
    assert.deepEqual(models.resolve('alpha', step, 50), { model: 'claude-4' });
  }
});

test('stream bytes are unchanged even when frames are fragmented and CRLF-delimited', async () => {
  const text = `data: {"model":"keepalive"}\r\n\r\ndata: {"model":\r\ndata: "gpt-6.2-sol"}\r\n\r\ndata: [DONE]\r\n\r\n`;
  const bytes = new TextEncoder().encode(`${text}é`);
  const chunks = Array.from(bytes, b => String.fromCharCode(b)).map((_, i) => bytes.slice(i, i + 1));
  const response = new Response(new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  const { models, bytes: out } = await stream(response);
  assert.deepEqual(out, Buffer.from(bytes));
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-6.2-sol' });
});

test('routing updates while chunks flow, before the stream finishes', async () => {
  const enc = new TextEncoder();
  let push!: (s: string) => void;
  let close!: () => void;
  const body = new ReadableStream<Uint8Array>({ start(c) { push = s => c.enqueue(enc.encode(s)); close = () => c.close(); } });
  const models = new RoutedModels(0);
  models.request(scope, 11);
  const event = { ...scope, response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }) };
  models.response(event, 20);
  const reader = event.response.body!.getReader();
  push(frame({ model: 'gpt-6.2-sol' }));
  await reader.read();
  close();
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-6.2-sol' });
  await reader.read();
});

test('unknown, missing, keepalive-only and alias-only streams stay unresolved', async () => {
  for (const frames of [['data: [DONE]\n\n'], [frame({ model: 'keepalive' })], [frame({ model: 'omo-orchestrator' })], [frame({ model: 42 })], [frame({ model: 'https://private.invalid/x' })], ['data: {not json\n\n']]) {
    const { models } = await stream(sse(frames));
    assert.equal(models.resolve('alpha', step, 50), undefined);
  }
});

test('multiple distinct models fail closed, even if a later one repeats', async () => {
  const { models } = await stream(sse([frame({ model: 'gpt-a' }), frame({ model: 'gpt-b' }), frame({ model: 'gpt-a' })]));
  assert.equal(models.resolve('alpha', step, 50), undefined);
});

test('a real header wins and the body is left untouched', async () => {
  const response = sse([frame({ model: 'other-model' })], { 'x-omniroute-model': 'gpt-5.4' });
  const body = response.body;
  const { models, event } = await stream(response);
  assert.equal(event.response.body, body);
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-5.4' });
});

test('non-SSE, failed or bodyless responses are not wrapped', async () => {
  for (const response of [new Response('{"model":"gpt-5"}', { headers: { 'content-type': 'application/json' } }), sse([frame({ model: 'gpt-5' })], {}, 500), new Response(null, { headers: { 'content-type': 'text/event-stream' } })]) {
    const body = response.body;
    const { models, event } = await stream(response, { read: false });
    assert.equal(event.response.body, body);
    assert.equal(models.resolve('alpha', step, 50), undefined);
  }
});

test('oversized events and unbounded streams are skipped without affecting bytes', async () => {
  const huge = frame({ model: 'gpt-huge', pad: 'x'.repeat(70 * 1024) });
  const frames = [huge, frame({ model: 'gpt-ok' })];
  const { models, bytes } = await stream(sse(frames));
  assert.equal(bytes!.length, Buffer.byteLength(frames.join('')));
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-ok' });
  const noNewline = await stream(sse(['data: ' + 'y'.repeat(200 * 1024), '\n\n', frame({ model: 'gpt-after' })]));
  assert.deepEqual(noNewline.models.resolve('alpha', step, 50), { model: 'gpt-after' });
});

test('late chunks cannot change a consumed, evicted or reset observation', async () => {
  const enc = new TextEncoder();
  const lazy = () => {
    let push!: (s: string) => void;
    let close!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = s => c.enqueue(enc.encode(s)); close = () => c.close(); } });
    return { body, push: (s: string) => push(s), close: () => close() };
  };
  const run = async (action: (models: RoutedModels) => void) => {
    const models = new RoutedModels(0, 3);
    const source = lazy();
    models.request(scope, 11);
    const event = { ...scope, response: new Response(source.body, { headers: { 'content-type': 'text/event-stream' } }) };
    models.response(event, 20);
    action(models);
    source.push(frame({ model: 'late-model' }));
    source.close();
    await drain(event.response);
    return models;
  };
  const consumed = await run(models => assert.equal(models.resolve('alpha', step, 50), undefined));
  assert.equal(consumed.resolve('alpha', step, 50), undefined);
  const reset = await run(models => models.reset(30));
  assert.equal(reset.resolve('alpha', step, 50), undefined);
  const evicted = await run(models => { models.request(scope, 21); models.request(scope, 22); });
  assert.equal(evicted.resolve('alpha', step, 50), undefined);
});

test('placeholder or alias headers are not proven routes, even though they match the model pattern', async () => {
  for (const name of ['keepalive', 'PING', 'omo-orchestrator', 'OMO-Orchestrator']) {
    const { models } = await stream(sse([frame({ model: 'gpt-6.2-sol' })], { 'x-omniroute-model': name, 'x-omniroute-provider': 'openai' }));
    assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-6.2-sol' });
    const none = await stream(sse([frame({ model: 'keepalive' })], { 'x-omniroute-model': name }));
    assert.equal(none.models.resolve('alpha', step, 50), undefined);
  }
});

test('only primary omniroute calls are wrapped, and a wrapped response is never wrapped again', async () => {
  const models = new RoutedModels(0);
  for (const event of [{ ...scope, kind: 'title' as const }, { ...scope, model: { providerID: 'other', id: 'x' } }]) {
    const response = sse([frame({ model: 'gpt-5' })]);
    const body = response.body;
    const e = { ...event, response };
    models.response(e, 20);
    assert.equal(e.response.body, body);
  }
  models.request(scope, 21);
  const e = { ...scope, response: sse([frame({ model: 'gpt-5' })]) };
  models.response(e, 25);
  const wrapped = e.response;
  models.response(e, 26);
  assert.equal(e.response, wrapped);
  assert.deepEqual(await drain(e.response), Buffer.from(frame({ model: 'gpt-5' })));
});

test('EOF without a trailing blank line still counts the final event', async () => {
  const { models } = await stream(sse(['data: {"model":"gpt-6.2-sol"}']));
  assert.deepEqual(models.resolve('alpha', step, 50), { model: 'gpt-6.2-sol' });
});

test('a stream longer than the scan limit cannot be verified and fails closed', async () => {
  const filler = `: ${'x'.repeat(60 * 1024)}\n`;
  const frames = [frame({ model: 'gpt-6.2-sol' }), ...Array.from({ length: 140 }, () => filler)];
  const { models, bytes } = await stream(sse(frames));
  assert.equal(bytes!.length, Buffer.byteLength(frames.join('')));
  assert.equal(models.resolve('alpha', step, 50), undefined);
});
