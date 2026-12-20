import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Host } from "@opencode/plugin/host";
import { execFileSync } from "node:child_process";

test("OpenCode V2 host resolves the package server entrypoint", async () => {
  const result = Host.resolve({ directory: process.cwd() });
  assert.equal(result.server, pathToFileURL(join(process.cwd(), "dist", "index.js")).href);
  assert.equal(result.rpc, pathToFileURL(join(process.cwd(), "dist", "rpc.js")).href);
  assert.equal(result.tui, pathToFileURL(join(process.cwd(), "src", "tui.tsx")).href);
  assert.deepEqual(result.gui, { format: "psychoscript", manifest: pathToFileURL(join(process.cwd(), "gui", "plugin.toml")).href });
  // Fresh Node process without the tsx loader: verify shipped JavaScript.
  const output = execFileSync(process.execPath, ["-e", `import('@opencode/plugin/host').then(async ({Host}) => { const mod = await Host.load(${JSON.stringify(result.server)}); console.log(mod.default.id + ':' + typeof mod.default.setup); })`], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  assert.equal(output.trim(), "wakacode:function");
});
