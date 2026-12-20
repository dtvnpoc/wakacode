import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openOutbox } from '../src/outbox.js';
import type { RecordEntry } from '../src/types.js';
const entry: RecordEntry = { id: 'event', heartbeat: { entity: 'x', type: 'app', category: 'coding', time: 1, user_agent: 'test' } };
const config = { apiKey: 'key', apiUrl: 'https://example.invalid/api', offline: true, privacyFingerprint: 'policy' };
test('durable outbox locks, flushes on close, and remembers acknowledgements', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  let sends = 0;
  const mock: typeof fetch = async () => { sends++; return new Response(JSON.stringify({ responses: [[{}, 201]] })); };
  try {
    const box = await openOutbox(config, () => {}, { directory, fetch: mock });
    await assert.rejects(openOutbox(config, () => {}, { directory, fetch: mock }));
    await Promise.all([box.enqueue(entry), box.enqueue(entry)]);
    await box.close();
    const reopened = await openOutbox(config, () => {}, { directory, fetch: mock });
    await reopened.enqueue(entry); await reopened.flush(); await reopened.close();
    assert.equal(sends, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('401 retains pending records for recovery after restart; stale temp removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  let sends = 0;
  try {
    const box = await openOutbox(config, () => {}, { directory, fetch: async () => { sends++; return new Response('', { status: 401 }); } });
    await box.enqueue(entry); await box.flush(); await box.close();
    assert.equal(sends, 1);
    const namespace = (await readdir(directory))[0]!;
    const temp = '00000000-0000-4000-8000-000000000000.tmp';
    await writeFile(join(directory, namespace, temp), 'stale');
    const reopened = await openOutbox(config, () => {}, { directory, fetch: async () => { sends++; return new Response(JSON.stringify({ responses: [[{}, 201]] })); } });
    assert.ok(!(await readdir(join(directory, namespace))).includes(temp));
    await reopened.close(); assert.equal(sends, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('stale locks fail closed pending manual recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  try {
    const box = await openOutbox(config, () => {}, { directory }); await box.close();
    const namespace = (await readdir(directory))[0]!;
    await writeFile(join(directory, namespace, 'owner.lock'), '999999999');
    await assert.rejects(openOutbox(config, () => {}, { directory }), /manually removing/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('timed-out close stops after the active batch and eventually releases ownership', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let sends = 0;
  const fetcher: typeof fetch = async () => { sends++; started(); await gate; return new Response(JSON.stringify({ responses: Array.from({ length: 25 }, () => [{}, 201]) })); };
  try {
    const box = await openOutbox(config, () => {}, { directory, fetch: fetcher, closeTimeoutMs: 20 });
    for (let i = 0; i < 26; i++) await box.enqueue({ ...entry, id: String(i) });
    const closing = box.close();
    await entered; await closing;
    await assert.rejects(openOutbox(config, () => {}, { directory }), /locked/);
    release();
    // Wait on observable lock release, rather than assuming filesystem timing.
    const namespace = (await readdir(directory))[0]!;
    for (let i = 0; i < 100 && (await readdir(join(directory, namespace))).includes('owner.lock'); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(sends, 1);
    const reopened = await openOutbox(config, () => {}, { directory, fetch: async () => new Response(JSON.stringify({ responses: [[{}, 201]] })) });
    await reopened.close();
  } finally { release?.(); await rm(directory, { recursive: true, force: true }); }
});
