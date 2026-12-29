import { randomUUID } from 'node:crypto';
import { link, lstat, open, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
const locked = () => new Error('Outbox is locked; cannot verify that its owner has exited');
async function checkDead(path, remove) {
    if (!(await lstat(path)).isFile())
        throw locked();
    const file = await open(path, 'r');
    try {
        const pinned = await file.stat({ bigint: true });
        if (!pinned.isFile() || !pinned.ino || pinned.size < 1n || pinned.size > 10n)
            throw locked();
        const text = await file.readFile('utf8');
        const pid = Number(text);
        if (!/^[1-9][0-9]*$/.test(text) || pid > 0x7fffffff)
            throw locked();
        let exited = false;
        try {
            process.kill(pid, 0);
        }
        catch (error) {
            if (error.code !== 'ESRCH')
                throw locked();
            exited = true;
        }
        if (!exited) {
            // A restarted Linux service can get the same PID (especially in a
            // container). A PID-only lock whose inode was last changed well before
            // this process started cannot have been published by this process.
            // Don't use file timestamps to take a lock from any other live PID.
            const start = performance.timeOrigin;
            const marginMs = 5_000;
            if (process.platform !== 'linux' || pid !== process.pid || !Number.isFinite(start)
                || Math.abs(Date.now() - (start + performance.now())) >= marginMs
                || pinned.ctimeMs <= 0n || Number(pinned.ctimeMs) >= start - marginMs)
                throw locked();
        }
        if (remove) {
            // A legacy owner could have released the path and exited during our probe.
            const current = await lstat(path, { bigint: true });
            if (!current.isFile() || current.dev !== pinned.dev || current.ino !== pinned.ino || current.ctimeNs !== pinned.ctimeNs)
                throw locked();
            await unlink(path);
        }
    }
    finally {
        await file.close();
    }
}
export async function acquireOwner(root) {
    const path = join(root, 'owner.lock');
    const stage = join(root, `owner.${randomUUID()}.stage`);
    // Publish a complete legacy-compatible PID without overwriting a competing claim.
    await writeFile(stage, String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
        try {
            await link(stage, path);
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            await checkDead(path, false);
            // Serialize reapers only. The OS releases the gate even on abrupt termination.
            const port = 20000 + parseInt(basename(root).slice(0, 4), 16) % 20000;
            const gate = createServer(socket => socket.destroy());
            await new Promise((resolve, reject) => {
                gate.once('error', reject);
                gate.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
            });
            try {
                await checkDead(path, true);
                await link(stage, path);
            }
            finally {
                gate.close();
            }
        }
    }
    finally {
        await unlink(stage).catch(() => { });
    }
    return () => unlink(path);
}
