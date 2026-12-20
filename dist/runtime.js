import { loadConfig } from "./config.js";
import { metadata, userAgent } from "./metadata.js";
import { openOutbox } from "./outbox.js";
import { Tracker } from "./tracker.js";
const report = (message) => console.warn(`[wakacode] ${message}`);
const types = [
    "session.execution.started", "session.execution.succeeded", "session.execution.failed",
    "session.execution.interrupted", "session.deleted", "session.model.selected", "session.moved",
    "session.step.started", "session.step.ended", "session.tool.input.started", "session.tool.called", "session.tool.success",
    "session.tool.failed", "session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
    "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
    "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
    "session.status", "session.idle",
];
/** The SDK stream is server-wide even when setup runs once per location. */
export function createCoordinator(log = report, dependencies = { loadConfig, openOutbox }) {
    const hosts = new Set();
    let runtime;
    let lifecycle = Promise.resolve();
    let retryTimer;
    function cancelRetry() { clearTimeout(retryTimer); retryTimer = undefined; }
    function retryStart() {
        if (retryTimer || !hosts.size || runtime)
            return;
        retryTimer = setTimeout(() => {
            retryTimer = undefined;
            void serial(async () => {
                const next = hosts.values().next().value;
                if (next && !runtime)
                    await start(next);
            });
        }, 5000);
        retryTimer.unref?.();
    }
    const serial = (fn) => {
        const run = lifecycle.then(fn);
        lifecycle = run.catch(() => log("Plugin lifecycle failed; check ~/.wakatime.cfg and the wakacode queue ownership lock. Tracking may be unavailable."));
        return lifecycle;
    };
    const work = (rt, fn) => {
        rt.operations = rt.operations.then(fn).catch(() => log("Unable to record activity; continuing."));
        return rt.operations;
    };
    function listen(rt, host) {
        rt.owner = host;
        const controller = new AbortController();
        let wake;
        const wait = () => new Promise(resolve => {
            const timer = setTimeout(() => { wake = undefined; resolve(); }, 5000);
            timer.unref?.();
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
        const task = (async () => {
            while (!controller.signal.aborted) {
                try {
                    for await (const event of host.event.subscribe({ types, signal: controller.signal })) {
                        if (controller.signal.aborted)
                            break;
                        await work(rt, () => rt.tracker.event(event));
                    }
                }
                catch {
                    if (!controller.signal.aborted)
                        log("Event stream disconnected; retrying.");
                }
                await work(rt, async () => rt.tracker.reset());
                if (!controller.signal.aborted)
                    await wait();
            }
        })();
        rt.stopStream = async () => { controller.abort(); wake?.(); await task; };
    }
    async function start(host) {
        const config = await dependencies.loadConfig();
        if (!config) {
            log("No API key configured; tracking disabled.");
            return;
        }
        let box;
        try {
            box = await dependencies.openOutbox(config, log);
        }
        catch {
            log("Cannot open heartbeat queue; retrying while plugin is loaded.");
            retryStart();
            return;
        }
        cancelRetry();
        const tracker = new Tracker({
            hostVersion: host.app.version,
            intervalMs: config.intervalMs,
            subscriptionPlan: config.subscriptionPlan,
            resolveMetadata: (directory, file) => metadata(config, directory, file),
            userAgent,
            emit: (entry) => box.enqueue(entry),
            getSession: (id) => (runtime?.owner ?? host).session.get({ sessionID: id }),
            log,
        });
        const rt = { tracker, box, operations: Promise.resolve(), ticking: false, timer: setInterval(() => {
                if (!runtime || runtime !== rt || rt.ticking)
                    return;
                rt.ticking = true;
                void work(rt, () => tracker.tick()).finally(() => { rt.ticking = false; });
                void box.flush().catch(() => log("Heartbeat sync failed; retrying later."));
            }, 5000) };
        rt.timer.unref?.();
        runtime = rt;
        listen(rt, host);
        void box.flush().catch(() => log("Pending heartbeat sync failed; retrying later."));
    }
    return {
        async attach(host) {
            // Keep a distinct token even if the host reuses a context for a reload.
            const instance = { app: host.app, event: host.event, session: host.session };
            await serial(async () => {
                hosts.add(instance);
                if (!runtime)
                    await start(instance);
            });
            let closed = false;
            return async () => {
                if (closed)
                    return;
                closed = true;
                await serial(async () => {
                    hosts.delete(instance);
                    if (!hosts.size)
                        cancelRetry();
                    const rt = runtime;
                    if (!rt || rt.owner !== instance)
                        return;
                    await rt.stopStream?.();
                    const next = hosts.values().next().value;
                    if (next) {
                        listen(rt, next);
                        return;
                    }
                    runtime = undefined;
                    clearInterval(rt.timer);
                    await rt.operations;
                    await rt.box.close();
                });
            };
        },
    };
}
// Survives separately evaluated copies of the package in a single server process.
const key = Symbol.for("wakacode.coordinator.v1");
const registry = globalThis;
export const coordinator = registry[key] ??= createCoordinator();
