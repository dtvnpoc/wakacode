import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { metadata, userAgent } from '../src/metadata.js';

test('metadata respects privacy and discovers a project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wakacode-meta-')); const oldHome = process.env.WAKATIME_HOME; const oldKey = process.env.WAKATIME_API_KEY;
  try {
    process.env.WAKATIME_HOME = dir; process.env.WAKATIME_API_KEY = 'test';
    await writeFile(join(dir, '.wakatime.cfg'), '[settings]\nhide_file_names = true\n');
    await mkdir(join(dir, '.git')); await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(dir, 'main.ts'), 'hello\nworld');
    const config = (await loadConfig())!;
    assert.equal(config.offline, true); assert.ok(config.privacyFingerprint);
    const result = await metadata(config, dir, 'main.ts'); assert.equal(result?.entity, 'HIDDEN'); assert.equal(result?.branch, 'main'); assert.equal(result?.lines, 2);
    assert.equal(await metadata(config, dir, '.wakatime.cfg'), undefined);
    assert.equal(await metadata(config, dir, '../outside'), undefined);
    assert.equal((await metadata(config, dir))?.entity, 'OpenCode');
    assert.match(userAgent('1', 'gpt-5.6'), /gpt\/5\.6/);
    assert.ok((await metadata(config, dir, 'deleted.ts'))?.entity);
    assert.equal((await metadata(config, dir, 'deleted.ts'))?.lines, undefined);
    assert.equal(await metadata({ ...config, exclude: [...config.exclude, /wakacode-meta/] }, dir), undefined);
    assert.equal(await metadata({ ...config, include: [/\.ts$/] }, dir), undefined);
    await writeFile(join(dir, '.wakatime-project'), 'named\nfeature\n');
    await writeFile(join(dir, 'main.ts'), "import x from 'example-package';\nimport './private';");
    const pathRule = { ...config, hideFileNames: [/main\.ts$/], hideProjectNames: [/main\.ts$/], hideBranchNames: [/main\.ts$/] };
    const filtered = await metadata(pathRule, dir, 'main.ts');
    assert.equal(filtered?.project, 'HIDDEN'); assert.equal(filtered?.branch, 'HIDDEN');
    assert.equal(filtered?.dependencies, undefined);
    assert.deepEqual((await metadata({ ...config, hideFileNames: false }, dir, 'main.ts'))?.dependencies, ['example-package']);
    assert.equal((await metadata(config, dir))?.branch, 'feature');
    assert.equal(await metadata(config, dir, '.git'), undefined);
  } finally { if (oldHome === undefined) delete process.env.WAKATIME_HOME; else process.env.WAKATIME_HOME = oldHome; if (oldKey === undefined) delete process.env.WAKATIME_API_KEY; else process.env.WAKATIME_API_KEY = oldKey; await rm(dir, { recursive: true, force: true }); }
});
