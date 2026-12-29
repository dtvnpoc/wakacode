import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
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
const ok: typeof fetch = async () => new Response(JSON.stringify({ responses: [[{}, 201]] }));
/** A PID that definitely belonged to a process that has already exited. */
const deadPid = () => {
  const child = spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  assert.equal(child.status, 0);
  assert.ok(child.pid && child.pid > 0);
  return child.pid;
};
test('dead-PID owner lock is recovered automatically; pending items and receipts survive', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  let sends = 0;
  const counting: typeof fetch = async (...args) => { sends++; return ok(...args); };
  try {
    // Leave a pending item behind (401 keeps it), then simulate a crashed owner.
    const first = await openOutbox(config, () => {}, { directory, fetch: async () => new Response('', { status: 401 }) });
    await first.enqueue(entry); await first.close();
    const namespace = (await readdir(directory))[0]!;
    const lock = join(directory, namespace, 'owner.lock');
    await writeFile(lock, String(deadPid()));
    const second = await openOutbox(config, () => {}, { directory, fetch: counting });
    await second.flush(); await second.close();
    assert.equal(sends, 1);
    // Crash again after the receipt was written: the item must not be resent.
    await writeFile(lock, String(deadPid()));
    const third = await openOutbox(config, () => {}, { directory, fetch: counting });
    assert.equal(await third.enqueue(entry), false);
    await third.flush(); await third.close();
    assert.equal(sends, 1);
    assert.ok(!(await readdir(join(directory, namespace))).includes('owner.lock'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('concurrent recovery contenders: exactly one wins, the others fail closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  try {
    const box = await openOutbox(config, () => {}, { directory }); await box.close();
    const namespace = (await readdir(directory))[0]!;
    await writeFile(join(directory, namespace, 'owner.lock'), String(deadPid()));
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => openOutbox(config, () => {}, { directory, fetch: ok })));
    const winners = results.filter(result => result.status === 'fulfilled');
    assert.equal(winners.length, 1);
    for (const result of results) if (result.status === 'rejected') {
      // Competitors may see the gate occupied, a disappearing stale marker,
      // a winning publication, or an already-live owner.
      assert.match(String(result.reason), /locked|EADDRINUSE|ENOENT|EEXIST/);
    }
    // The winner still holds the lock until it closes.
    await assert.rejects(openOutbox(config, () => {}, { directory, fetch: ok }), /locked/);
    await (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof openOutbox>>>).value.close();
    const reopened = await openOutbox(config, () => {}, { directory, fetch: ok }); await reopened.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('malformed and live owner locks are left untouched and fail closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-test-'));
  try {
    const box = await openOutbox(config, () => {}, { directory }); await box.close();
    const namespace = (await readdir(directory))[0]!;
    const lock = join(directory, namespace, 'owner.lock');
    for (const content of ['', 'abc', '-1', '0', '12 34', '1e3', String(process.pid), String(process.ppid)]) {
      await writeFile(lock, content);
      await assert.rejects(openOutbox(config, () => {}, { directory }), /locked/, `content ${JSON.stringify(content)}`);
      assert.equal(await readFile(lock, 'utf8'), content);
    }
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

test('a legacy lock from before service startup cannot block a reused server PID', { skip: process.platform !== 'linux' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-reused-pid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await openOutbox(config, () => {}, { directory, fetch: async () => new Response('', { status: 401 }) });
  await first.enqueue(entry);
  await first.close();
  const namespace = (await readdir(directory))[0]!;
  const lock = join(directory, namespace, 'owner.lock');
  await writeFile(lock, String(process.pid));
  // Simulate a service that started after a previous process left this PID-only lock.
  const origin = performance.timeOrigin;
  const start = t.mock.getter(Object.getPrototypeOf(performance), 'timeOrigin', () => origin + 60_000);
  const clock = t.mock.method(Date, 'now', () => Math.floor(performance.timeOrigin + performance.now()));
  let sent = 0;
  const reopened = await openOutbox(config, () => {}, { directory, fetch: async (...args) => { sent++; return ok(...args); } });
  clock.mock.restore();
  start.mock.restore();
  try {
    await assert.rejects(openOutbox(config, () => {}, { directory }), /locked/);
    await reopened.flush();
    assert.equal(sent, 1);
    assert.equal(reopened.status?.().delivery, 'synced');
  } finally { await reopened.close(); }
});
