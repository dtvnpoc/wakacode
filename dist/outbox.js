import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sendHeartbeats } from "./transport.js";
const hash = (value) => createHash('sha256').update(value).digest('hex');
const MAX_ITEMS = 10000;
const MAX_BYTES = 64 * 1024;
const MAX_RECEIPTS = 10000;
/** A lock is deliberately never stolen: after a crash remove the lock manually after verifying the owner is dead. */
export async function openOutbox(config, log, options = {}) {
    if (config.offline && !config.privacyFingerprint)
        throw new Error('Durable outbox requires a privacy fingerprint');
    const root = join(options.directory ?? join(process.env.WAKATIME_HOME || join(homedir(), '.wakatime'), 'wakacode'), hash(JSON.stringify([config.apiUrl, config.apiKey, config.machine ?? '', config.privacyFingerprint ?? ''])));
    const pending = new Map();
    const receipts = new Set();
    let lock;
    let closed = false;
    let active;
    let nextAttempt = 0;
    let failures = 0;
    let retainedInvalid = 0;
    let lastSync = null;
    let delivery = 'idle';
    const safeLog = (message) => { try {
        log(message);
    }
    catch { /* logging must not affect delivery */ } };
    if (config.offline) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        try {
            lock = await open(join(root, 'owner.lock'), 'wx', 0o600);
        }
        catch {
            throw new Error('Outbox is locked; verify its owner is dead before manually removing owner.lock');
        }
        try {
            await lock.writeFile(String(process.pid));
            const names = await readdir(root);
            // Only files bearing our random temporary-file format can be removed.
            // The exclusive owner lock ensures no other writer is using them.
            for (const name of names) {
                if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(name)) {
                    await unlink(join(root, name)).catch(() => safeLog('Could not remove stale outbox temporary file.'));
                }
            }
            const itemNames = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name));
            const receiptNames = names.filter(name => /^[a-f0-9]{64}\.receipt$/.test(name));
            if (itemNames.length > MAX_ITEMS)
                safeLog('Outbox exceeds item capacity; existing items retained.');
            if (receiptNames.length > MAX_RECEIPTS)
                safeLog('Outbox exceeds receipt capacity; receipts retained until next flush.');
            for (const name of names) {
                if (/^[a-f0-9]{64}\.receipt$/.test(name))
                    receipts.add(name.slice(0, 64));
                if (!/^[a-f0-9]{64}\.json$/.test(name))
                    continue;
                try {
                    if ((await stat(join(root, name))).size > MAX_BYTES)
                        throw new Error();
                    const text = await readFile(join(root, name), 'utf8');
                    if (Buffer.byteLength(text) > MAX_BYTES)
                        throw new Error();
                    const entry = JSON.parse(text);
                    if (!entry || typeof entry.id !== 'string' || hash(entry.id) !== name.slice(0, 64) || !entry.heartbeat || typeof entry.heartbeat !== 'object')
                        throw new Error();
                    if (receipts.has(hash(entry.id))) {
                        await unlink(join(root, name));
                        continue;
                    }
                    pending.set(entry.id, entry);
                }
                catch {
                    retainedInvalid++;
                    safeLog('Invalid outbox item retained for manual inspection.');
                }
            }
            // Directory ordering is not guaranteed: receipts may have appeared after payloads.
            for (const [id] of pending)
                if (receipts.has(hash(id))) {
                    await unlink(join(root, `${hash(id)}.json`));
                    pending.delete(id);
                }
        }
        catch (error) {
            await lock.close();
            await unlink(join(root, 'owner.lock')).catch(() => { });
            throw error;
        }
    }
    async function atomic(path, data) {
        const temp = join(root, `${randomUUID()}.tmp`);
        try {
            await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
            await rename(temp, path);
        }
        finally {
            await unlink(temp).catch(() => { });
        }
    }
    // Serialize enqueue mutations, including concurrent duplicate IDs.
    let queue = Promise.resolve();
    function mutate(fn) {
        const result = queue.then(fn);
        queue = result.then(() => { }, () => { });
        return result;
    }
    async function enqueue(entry) {
        if (closed)
            throw new Error('Outbox is closed');
        return mutate(async () => {
            if (closed)
                throw new Error('Outbox is closed');
            if (!entry || typeof entry.id !== 'string' || !entry.id || !entry.heartbeat)
                throw new Error('Invalid outbox entry');
            const key = hash(entry.id);
            if (pending.has(entry.id) || receipts.has(key))
                return false;
            if (pending.size + retainedInvalid >= MAX_ITEMS) {
                safeLog('Outbox capacity reached; heartbeat not queued.');
                throw new Error('Outbox capacity reached');
            }
            const text = JSON.stringify(entry);
            if (Buffer.byteLength(text) > MAX_BYTES) {
                safeLog('Oversized heartbeat not queued.');
                throw new Error('Outbox item too large');
            }
            if (config.offline)
                await atomic(join(root, `${key}.json`), text);
            pending.set(entry.id, JSON.parse(text));
            return true;
        });
    }
    async function runFlush() {
        await queue;
        if (Date.now() < nextAttempt || !pending.size)
            return;
        const batch = [...pending.values()].slice(0, 25);
        delivery = 'syncing';
        let results;
        try {
            results = await sendHeartbeats(config, batch, options.fetch);
        }
        catch (error) {
            delivery = 'retrying';
            throw error;
        }
        await mutate(async () => {
            let retry = false;
            let delay = 0;
            for (const result of results) {
                if (result.outcome === 'retry') {
                    retry = true;
                    delay = Math.max(delay, result.retryAfterMs ?? 0);
                    // Move the attempted record behind unattempted records.
                    const entry = pending.get(result.id);
                    if (entry) {
                        pending.delete(result.id);
                        pending.set(result.id, entry);
                    }
                    continue;
                }
                const key = hash(result.id);
                if (result.outcome === 'drop')
                    safeLog('A permanently rejected heartbeat was discarded.');
                if (config.offline) {
                    // Receipt first: a crash between receipt and deletion cannot resend an accepted item.
                    await atomic(join(root, `${key}.receipt`), '');
                    receipts.add(key);
                    await unlink(join(root, `${key}.json`)).catch(() => { });
                }
                else
                    receipts.add(key);
                pending.delete(result.id);
            }
            while (receipts.size > MAX_RECEIPTS) {
                const oldest = receipts.values().next().value;
                if (config.offline)
                    await unlink(join(root, `${oldest}.receipt`)).catch(() => { });
                receipts.delete(oldest);
                safeLog('Old outbox deduplication receipt expired.');
            }
            if (results.some(result => result.outcome === 'ack'))
                lastSync = Date.now();
            delivery = retry ? 'retrying' : results.some(result => result.outcome === 'ack') ? 'synced' : 'idle';
            if (retry) {
                failures++;
                nextAttempt = Date.now() + Math.max(delay, Math.min(300000, 1000 * 2 ** Math.min(failures - 1, 8)));
            }
            else {
                failures = 0;
                nextAttempt = 0;
            }
        });
    }
    function flush() {
        if (closed)
            return Promise.resolve();
        if (!active)
            active = runFlush().finally(() => { active = undefined; });
        return active;
    }
    let closing;
    function close() {
        if (closing)
            return closing;
        closed = true;
        closing = (async () => {
            let stopped = false;
            const finish = async () => {
                try {
                    await queue;
                    if (active)
                        await active;
                    // Never start another batch after the close deadline.
                    while (!stopped && pending.size && Date.now() >= nextAttempt) {
                        const count = pending.size;
                        await runFlush();
                        if (pending.size >= count)
                            break;
                    }
                }
                finally {
                    if (!config.offline && pending.size)
                        safeLog('In-memory outbox closed with undelivered heartbeats.');
                    // Keep ownership until all in-flight fetches and mutations settle, even
                    // if the caller has already stopped waiting for close().
                    if (lock) {
                        await lock.close();
                        await unlink(join(root, 'owner.lock'));
                        lock = undefined;
                    }
                }
            };
            let timer;
            const work = finish();
            try {
                await Promise.race([work, new Promise(resolve => { timer = setTimeout(() => { stopped = true; safeLog('Outbox close timed out; lock will be released after in-flight work settles.'); resolve(); }, Math.max(0, options.closeTimeoutMs ?? 11000)); })]);
            }
            finally {
                if (timer)
                    clearTimeout(timer);
            }
            // Promise.race observes work's rejection even if the deadline won; report
            // later cleanup failures rather than silently leaving a lock behind.
            if (stopped)
                void work.catch(() => safeLog('Outbox background close failed; manual lock recovery may be required.'));
        })();
        return closing;
    }
    return { enqueue, flush, close, status: () => ({ pending: pending.size + retainedInvalid, delivery, lastSync }) };
}
