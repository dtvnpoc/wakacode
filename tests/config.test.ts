import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

test('loads isolated configuration, imports, and environment key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wakacode-config-')); const oldHome = process.env.WAKATIME_HOME; const oldKey = process.env.WAKATIME_API_KEY;
  try {
    process.env.WAKATIME_HOME = dir; delete process.env.WAKATIME_API_KEY;
    assert.equal(await loadConfig(), undefined);
    await writeFile(join(dir, 'shared.cfg'), '[settings]\napi_key = imported\nexclude =\n  private\n');
    await writeFile(join(dir, '.wakatime.cfg'), '[settings]\nimport_cfg = shared.cfg\napi_url = http://localhost:3000/api\nhide_file_names = true\n');
    process.env.WAKATIME_API_KEY = 'environment';
    const config = await loadConfig(); assert.equal(config?.apiKey, 'environment'); assert.equal(config?.apiUrl, 'http://localhost:3000/api'); assert.equal(config?.hideFileNames, true); assert.ok(config?.exclude.some(p => p.test('private')));
    await writeFile(join(dir, '.wakatime.cfg'), '[settings]\n  api_key = some-key\n  hide_file_names = true\n  exclude =\n    private\n  offline = false\n');
    const indented = await loadConfig(); assert.equal(indented?.hideFileNames, true); assert.equal(indented?.offline, false); assert.ok(indented?.exclude.some(p => p.test('private')));
    await writeFile(join(dir, '.wakatime.cfg'), '[settings]\napi_key = secret\nexclude = [\n');
    await assert.rejects(loadConfig(), e => e instanceof Error && !e.message.includes('secret'));
  } finally { if (oldHome === undefined) delete process.env.WAKATIME_HOME; else process.env.WAKATIME_HOME = oldHome; if (oldKey === undefined) delete process.env.WAKATIME_API_KEY; else process.env.WAKATIME_API_KEY = oldKey; await rm(dir, { recursive: true, force: true }); }
});
