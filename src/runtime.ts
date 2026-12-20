import type { Plugin } from "@opencode/plugin";
import { loadConfig } from "./config.ts";
import { metadata, userAgent } from "./metadata.ts";
import { openOutbox } from "./outbox.ts";
import { Tracker } from "./tracker.ts";
import type { Log } from "./types.ts";
import { createStatus } from "./status.ts";
import { WakaCode } from "./rpc.ts";
import { RoutedModels } from "./routed-model.ts";

type Context = Plugin.Context;
type Host = Pick<Context, "app" | "event" | "session">;
const report: Log = (message) => console.warn(`[wakacode] ${message}`);
const types = [
  "session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.deleted", "session.model.selected", "session.moved",
  "session.step.started", "session.step.ended", "session.step.failed", "session.tool.input.started", "session.tool.called", "session.tool.success",
  "session.tool.failed", "session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
  "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
  "session.status", "session.idle",
] as const;

/** The SDK stream is server-wide even when setup runs once per location. */
export function createCoordinator(log: Log = report, dependencies = { loadConfig, openOutbox }) {
  type Runtime = {
    tracker: Tracker;
    box: Awaited<ReturnType<typeof openOutbox>>;
    config: NonNullable<Awaited<ReturnType<typeof loadConfig>>>;
    timer: ReturnType<typeof setInterval>;
    stopStream?: () => Promise<void>;
    owner?: Host;
    operations: Promise<void>;
    ticking: boolean;
  };
  const status = createStatus();
  const routedModels = new RoutedModels();
  const hosts = new Set<Host>();
  let runtime: Runtime | undefined;
  let lifecycle = Promise.resolve();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelRetry() { clearTimeout(retryTimer); retryTimer = undefined; }
  function retryStart() {
    if (retryTimer || !hosts.size || runtime) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void serial(async () => {
        const next = hosts.values().next().value;
        if (next && !runtime) await start(next);
      });
    }, 5000);
    retryTimer.unref?.();
  }
  const serial = (fn: () => Promise<void>) => {
    const run = lifecycle.then(fn);
    lifecycle = run.catch(() => { status.state.tracking = 'error'; log("Plugin lifecycle failed; check ~/.wakatime.cfg and the wakacode queue ownership lock. Tracking may be unavailable."); });
    return lifecycle;
  };
  const work = (rt: Runtime, fn: () => Promise<void>) => {
    rt.operations = rt.operations.then(fn).catch(() => log("Unable to record activity; continuing."));
    return rt.operations;
  };
  function listen(rt: Runtime, host: Host) {
    rt.owner = host;
    const controller = new AbortController();
    let wake: (() => void) | undefined;
    const wait = () => new Promise<void>(resolve => {
      const timer = setTimeout(() => { wake = undefined; resolve(); }, 5000);
      timer.unref?.();
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    });
    const task = (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of host.event.subscribe({ types, signal: controller.signal })) {
            if (controller.signal.aborted) break;
            await work(rt, () => rt.tracker.event(event));
          }
        } catch {
          if (!controller.signal.aborted) log("Event stream disconnected; retrying.");
        }
        await work(rt, async () => rt.tracker.reset());
        if (!controller.signal.aborted) await wait();
      }
    })();
    rt.stopStream = async () => { controller.abort(); wake?.(); await task; };
  }
  async function start(host: Host) {
    const config = await dependencies.loadConfig();
    if (!config) { status.state.tracking = 'disabled'; status.configure(); log("No API key configured; tracking disabled."); return; }
    let box: Awaited<ReturnType<typeof openOutbox>>;
    try { box = await dependencies.openOutbox(config, log); }
    catch { status.state.tracking = 'error'; status.configure(); log("Cannot open heartbeat queue; retrying while plugin is loaded."); retryStart(); return; }
    cancelRetry();
    status.configure(config);
    status.state.tracking = 'ready';
    routedModels.reset();
    const tracker = new Tracker({
      routedModels,
      hostVersion: host.app.version,
      intervalMs: config.intervalMs,
      subscriptionPlan: config.subscriptionPlan,
      resolveMetadata: (directory, file) => metadata(config, directory, file),
      userAgent,
      emit: async (entry) => { if (await box.enqueue(entry)) status.record(entry.heartbeat, entry.modelProvider); },
      getSession: (id) => (runtime?.owner ?? host).session.get({ sessionID: id }),
      log,
    });
    const rt: Runtime = { tracker, box, config, operations: Promise.resolve(), ticking: false, timer: setInterval(() => {
      if (!runtime || runtime !== rt || rt.ticking) return;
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
    async attach(host: Context): Promise<() => Promise<void>> {
      const registration = await host.rpc.register(WakaCode, { status: async () => {
        const rt = runtime;
        const delivery = rt?.box.status?.();
        if (delivery) Object.assign(status.state, delivery);
        let project: string | null = null;
        if (rt && host.location?.directory) {
          try { project = (await metadata(rt.config, host.location.directory))?.project ?? null; } catch { /* unavailable */ }
        }
        return status.snapshot(runtime === rt ? project : null);
      } });
      const hooks: { dispose(): Promise<void> }[] = [];
      try {
        if (host.session.hook) {
          hooks.push(await host.session.hook('http.request', event => {
            if (runtime) routedModels.request(event);
          }, { providerID: 'omniroute' }));
          hooks.push(await host.session.hook('http.response', event => {
            if (runtime) routedModels.response(event);
          }, { providerID: 'omniroute' }));
        }
      } catch {
        for (const hook of hooks.splice(0)) await hook.dispose().catch(() => {});
        log('Resolved-model hooks unavailable; using requested model names.');
      }
      // Keep a distinct token even if the host reuses a context for a reload.
      const instance = { app: host.app, event: host.event, session: host.session };
      await serial(async () => {
        hosts.add(instance);
        if (!runtime) await start(instance);
      });
      let closed = false;
      return async () => {
        if (closed) return;
        closed = true;
        for (const hook of hooks) await hook.dispose().catch(() => log('Unable to dispose resolved-model hook.'));
        try { await registration.dispose(); } catch { log("Unable to dispose status RPC registration."); }
        finally { await serial(async () => {
          hosts.delete(instance);
          if (!hosts.size) cancelRetry();
          const rt = runtime;
          if (!rt || rt.owner !== instance) return;
          await rt.stopStream?.();
          const next = hosts.values().next().value;
          if (next) { listen(rt, next); return; }
          runtime = undefined;
          status.configure();
          status.state.tracking = 'starting';
          status.state.delivery = 'idle'; status.state.pending = 0; status.state.lastSync = null;
          clearInterval(rt.timer);
          await rt.operations;
          await rt.box.close();
        }); }
      };
    },
  };
}

// Survives separately evaluated copies of the package in a single server process.
const key = Symbol.for("wakacode.coordinator.v1");
const registry = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createCoordinator> };
export const coordinator = registry[key] ??= createCoordinator();
