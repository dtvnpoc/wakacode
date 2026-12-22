import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinator } from "../src/runtime.js";
import { loadConfig } from "../src/config.js";
import type { Plugin } from "@opencode/plugin";
import type { RecordEntry } from "../src/types.js";

test("one server subscription serves both client locations; owner handoff and last cleanup", async () => {
  const home = await mkdtemp(join(tmpdir(), "wakacode-runtime-"));
  const previous = process.env.WAKATIME_HOME;
  const previousKey = process.env.WAKATIME_API_KEY;
  process.env.WAKATIME_HOME = home;
  delete process.env.WAKATIME_API_KEY;
  try {
    await writeFile(join(home, ".wakatime.cfg"), "[settings]\napi_key = mock\napi_url = https://example.invalid/api/v1\n");
    const config = await loadConfig();
    assert.ok(config);
    let opens = 0, closes = 0, streams = 0, stops = 0;
    const records: RecordEntry[] = [];
    const handlers: Array<() => Promise<any>> = [];
    const options = { api_key: "plugin-option" };
    const loaded: unknown[] = [];
    const host = () => ({
      options,
      app: { version: "2.6.6", name: "opencode", channel: "stable" },
      location: { directory: home },
      session: {},
      rpc: { register: async (_definition: unknown, methods: { status: () => Promise<any> }) => { handlers.push(methods.status); return { dispose: async () => {} }; } },
      event: { async *subscribe({ signal }: { signal: AbortSignal }) {
        streams++;
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        stops++;
      } },
    }) as unknown as Plugin.Context;
    const messages: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: { projects: [] } }));
    const runtime = createCoordinator(message => messages.push(message), {
      loadConfig: async (value?: Readonly<Record<string, unknown>>) => { loaded.push(value); return config; },
      openOutbox: async () => {
        opens++;
        return { enqueue: async record => { records.push(record); return true; }, flush: async () => {}, close: async () => { closes++; } };
      },
    });
    const detachFirst = await runtime.attach(host());
    const detachSecond = await runtime.attach(host());
    const snapshot = await handlers[0]!();
    assert.equal(snapshot.project, home.split(/[\\/]/).at(-1));
    assert.ok(!('inputTokens' in snapshot));
    globalThis.fetch = originalFetch;
    assert.equal(opens, 1);
    assert.deepEqual(loaded, [options]);
    assert.equal(streams, 1);
    await detachFirst();
    assert.equal(stops, 1);
    assert.equal(streams, 2);
    assert.equal(closes, 0);
    await detachSecond();
    assert.equal(stops, 2);
    assert.equal(closes, 1);
    assert.deepEqual(messages, []);
    assert.deepEqual(records, []);
  } finally {
    if (previous === undefined) delete process.env.WAKATIME_HOME; else process.env.WAKATIME_HOME = previous;
    if (previousKey === undefined) delete process.env.WAKATIME_API_KEY; else process.env.WAKATIME_API_KEY = previousKey;
    await rm(home, { recursive: true, force: true });
  }
});
