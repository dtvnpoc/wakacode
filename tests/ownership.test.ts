import assert from 'node:assert/strict';
import { once } from 'node:events';
import { renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireOwner } from '../src/ownership.js';

test('permission failures and a busy recovery gate leave the original owner untouched', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, '1234');
  await mkdir(root);
  const path = join(root, 'owner.lock');
  await writeFile(path, '123');
  let code = 'EPERM';
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(), { code }); });
  await assert.rejects(acquireOwner(root), /locked/);
  assert.equal(await readFile(path, 'utf8'), '123');
  code = 'ESRCH';
  const gate = createServer();
  gate.listen(20000 + 0x1234, '127.0.0.1');
  await once(gate, 'listening');
  try {
    await assert.rejects(acquireOwner(root), { code: 'EADDRINUSE' });
    assert.equal(await readFile(path, 'utf8'), '123');
  } finally { gate.close(); }
});

test('a successor replacing the lock during the final PID check is protected', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wakacode-race-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, '3456');
  await mkdir(root);
  const path = join(root, 'owner.lock');
  await writeFile(path, '123');
  let probes = 0;
  t.mock.method(process, 'kill', () => {
    if (++probes === 2) {
      renameSync(path, `${path}.old`);
      writeFileSync(path, '456');
    }
    throw Object.assign(new Error(), { code: 'ESRCH' });
  });
  await assert.rejects(acquireOwner(root), /locked/);
  assert.equal(await readFile(path, 'utf8'), '456');
});
