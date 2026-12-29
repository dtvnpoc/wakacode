import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import type { OpenCodeEvent, SessionInfo, SessionExecutionStarted, SessionStepStarted, SessionStepEnded, SessionToolInputStarted, SessionToolCalled, SessionToolSuccess, SessionInboxEnqueued, SessionInboxDelivered, PermissionAsked, PermissionReplied, FormCreated, FormReplied, SessionExecutionSucceeded } from "@opencode/client";
import { Tracker } from "../src/tracker.js";
import type { RecordEntry } from "../src/types.js";

const root = resolve("tracker-project");
const durable = { aggregateID: "s", seq: 1, version: 1 as const };
const base = (id: string, created: number) => ({ id, created, durable, location: { directory: root } });
function setup() {
  const records: RecordEntry[] = [];
  const lookups: string[] = [];
  const tracker = new Tracker({ hostVersion: "2.6.6", intervalMs: 60_000, subscriptionPlan: "pro", log: () => {},
    userAgent: (version, model) => `${version}:${model ?? "none"}`,
    getSession: async id => ({ id, location: { directory: root } }) as SessionInfo,
    resolveMetadata: async (directory, file) => {
      lookups.push(`${directory}|${file ?? "app"}`);
      if (file && !(file.startsWith(directory + sep))) return undefined;
      return { entity: file ?? "OpenCode", type: file ? "file" : "app", project: "project" };
    },
    emit: async entry => { records.push(entry); },
  });
  return { tracker, records, lookups };
}
const start = (id = "start", at = 1_000): SessionExecutionStarted => ({ ...base(id, at), type: "session.execution.started", data: { sessionID: "s" } });
const step = (id: string, message: string, model: string, at: number): SessionStepStarted => ({ ...base(id, at), type: "session.step.started", data: { sessionID: "s", assistantMessageID: message, agent: "agent", model: { id: model, providerID: "provider" }, started: at } });
const endStep = (id: string, message: string, at: number): SessionStepEnded => ({ ...base(id, at), type: "session.step.ended", data: { sessionID: "s", assistantMessageID: message, finish: "stop", cost: 0, tokens: { input: 100, output: 20, reasoning: 3, cache: { read: 40, write: 5 } } } });
const declared = (id: string, name: string, call = "call"): SessionToolInputStarted => ({ ...base(id, 3_000), type: "session.tool.input.started", data: { sessionID: "s", assistantMessageID: "m", id: call, name } });
const called = (id: string, call = "call"): SessionToolCalled => ({ ...base(id, 4_000), type: "session.tool.called", data: { sessionID: "s", assistantMessageID: "m", id: call, input: { content: "secret source" }, executed: false } });
const success = (id: string, call = "call"): SessionToolSuccess => ({ ...base(id, 5_000), durable: { ...durable, version: 2 }, type: "session.tool.success", data: { sessionID: "s", assistantMessageID: "m", id: call, content: [{ type: "text", text: "secret result" }], executed: false, metadata: { files: [{ file: "a.ts", patch: "secret patch", additions: 4, deletions: 2, status: "modified" }, { file: "b.ts", patch: "secret patch", additions: 1, deletions: 0, status: "added" }] } } });

test("incremental step usage uses the matching step model and deduplicates", async () => {
  const { tracker, records } = setup();
  await tracker.event(start());
  await tracker.event(step("step1", "m1", "model-one", 2_000));
  await tracker.event(step("step2", "m2", "model-two", 2_100));
  const first = endStep("end1", "m1", 3_000);
  await tracker.event(first); await tracker.event(first);
  await tracker.event(endStep("end2", "m2", 4_000));
  const usage = records.filter(r => r.heartbeat.ai_input_tokens !== undefined);
  assert.equal(usage.length, 2);
  assert.deepEqual(usage.map(r => [r.heartbeat.ai_model, r.heartbeat.ai_input_tokens, r.heartbeat.ai_cached_input_tokens, r.heartbeat.ai_output_tokens]), [["model-one", 105, 40, 23], ["model-two", 105, 40, 23]]);
  assert.equal(usage[0]?.heartbeat.user_agent, "2.6.6:model-one");
  tracker.reset(); await tracker.event(first); assert.equal(records.length, 3);
});

test("correlated successful edits emit per-file structured diffs, not content", async () => {
  const { tracker, records } = setup();
  await tracker.event(start()); await tracker.event(step("step", "m", "model", 2_000));
  await tracker.event(declared("decl", "apply_patch")); await tracker.event(called("call-event"));
  const done = success("success"); await tracker.event(done); await tracker.event(done);
  const writes = records.filter(r => r.heartbeat.is_write);
  assert.deepEqual(writes.map(r => [r.id, r.heartbeat.entity, r.heartbeat.line_additions, r.heartbeat.line_deletions, r.heartbeat.ai_line_changes]), [["event:success:0", resolve(root, "a.ts"), 4, 2, 2], ["event:success:1", resolve(root, "b.ts"), 1, 0, 1]]);
  await tracker.event(declared("other", "bash", "other")); await tracker.event(called("other-call", "other")); await tracker.event(success("other-success", "other"));
  await tracker.event(success("unmatched", "missing"));
  assert.equal(records.filter(r => r.heartbeat.is_write).length, 2);
  assert.doesNotMatch(JSON.stringify(records), /secret/);
});

test("prompt length only for delivered user prompts, never synthetic or content", async () => {
  const { tracker, records } = setup();
  const enqueued: SessionInboxEnqueued = { ...base("enqueue", 1_000), type: "session.inbox.enqueued", data: { sessionID: "s", inboxID: "inbox", item: { type: "user", delivery: "queue", payload: { text: "private prompt😀" } } } };
  const delivered: SessionInboxDelivered = { ...base("deliver", 2_000), type: "session.inbox.delivered", data: { sessionID: "s", inboxID: "inbox" } };
  await tracker.event(enqueued); await tracker.event(delivered); await tracker.event(delivered);
  const synthetic: SessionInboxEnqueued = { ...base("syn", 3_000), type: "session.inbox.enqueued", data: { sessionID: "s", inboxID: "syn", item: { type: "synthetic", delivery: "queue", payload: { text: "secret synthetic" } } } };
  await tracker.event(synthetic); await tracker.event({ ...delivered, id: "deliver-syn", data: { sessionID: "s", inboxID: "syn" } });
  assert.equal(records.length, 1); assert.equal(records[0]?.heartbeat.ai_prompt_length, 15); assert.doesNotMatch(JSON.stringify(records), /private|secret/);
});

test("only active execution ticks, waits pause, stale and reconnect stop", async () => {
  const { tracker, records } = setup();
  await tracker.tick(1_000); await tracker.event(start()); await tracker.tick(61_000);
  const ask: PermissionAsked = { id: "ask", created: 62_000, type: "permission.asked", location: { directory: root }, data: { id: "p", sessionID: "s", action: "edit", resources: [] } };
  const form: FormCreated = { id: "form", created: 63_000, type: "form.created", location: { directory: root }, data: { form: { id: "f", sessionID: "s", title: "question", fields: [{ type: "string", key: "x" }] } } };
  await tracker.event(ask); await tracker.event(form); const paused = records.length; await tracker.tick(200_000); assert.equal(records.length, paused);
  const reply: PermissionReplied = { id: "reply", created: 200_000, type: "permission.replied", data: { sessionID: "s", requestID: "p", reply: "once" } };
  await tracker.event(reply); assert.equal(records.length, paused);
  const answer: FormReplied = { id: "answer", created: 201_000, type: "form.replied", data: { id: "f", sessionID: "s", answer: {} } };
  await tracker.event(answer); assert.equal(records.length, paused + 1);
  await tracker.tick(262_000); assert.equal(records.length, paused + 2);
  await tracker.tick(600_001); assert.equal(records.length, paused + 2);
  const terminal: SessionExecutionSucceeded = { ...base("end", 600_002), type: "session.execution.succeeded", data: { sessionID: "s" } };
  await tracker.event(terminal); await tracker.tick(700_000); assert.equal(records.length, paused + 2);
  tracker.reset(); await tracker.tick(710_000); assert.equal(records.length, paused + 2);
});

test("missing location resolves only the same session and untrusted file is rejected by metadata", async () => {
  const { tracker, records, lookups } = setup();
  const missing: OpenCodeEvent = { ...start(), location: undefined };
  await tracker.event(missing); await tracker.event(step("step", "m", "model", 2_000));
  await tracker.event(declared("decl", "edit")); await tracker.event(called("call"));
  const result = success("write"); result.data.metadata = { files: [{ file: "../outside.ts", additions: 1, deletions: 0 }] };
  await tracker.event(result);
  assert.equal(records.length, 1); assert.ok(lookups.every(value => value.startsWith(root + "|")));
});

test("successful read is a non-write file heartbeat", async () => {
  const { tracker, records } = setup();
  await tracker.event(start()); await tracker.event(step("step", "m", "model", 2_000));
  await tracker.event(declared("decl", "read"));
  const call = called("call"); call.data.input = { filePath: "a.ts" };
  await tracker.event(call); await tracker.event(success("read"));
  assert.equal(records.at(-1)?.heartbeat.entity, resolve(root, "a.ts"));
  assert.equal(records.at(-1)?.heartbeat.is_write, false);
  assert.equal(records.at(-1)?.heartbeat.ai_line_changes, undefined);
});

test("invalid token fields are omitted and unknown step model is not guessed", async () => {
  const { tracker, records } = setup();
  await tracker.event(start()); await tracker.event(step("other-step", "other", "wrong-model", 2_000));
  const done = endStep("invalid", "missing", 3_000);
  done.data.tokens = { input: -1, output: 10, reasoning: 2, cache: { read: Number.NaN, write: 5 } };
  await tracker.event(done);
  const hb = records.at(-1)!.heartbeat;
  assert.equal(hb.ai_model, undefined); assert.equal(hb.user_agent, "2.6.6:none");
  assert.equal(hb.ai_input_tokens, undefined); assert.equal(hb.ai_cached_input_tokens, undefined); assert.equal(hb.ai_output_tokens, 12);
});

test("nested subagents retain their own file and model while sharing the root project", async () => {
  const rootDir = resolve("group-root"), childDir = resolve("group-child"), nestedDir = resolve("group-nested");
  const sessions: Record<string, { id: string; parentID?: string; location: { directory: string } }> = {
    parent: { id: "parent", location: { directory: rootDir } },
    child: { id: "child", parentID: "parent", location: { directory: childDir } },
    nested: { id: "nested", parentID: "child", location: { directory: nestedDir } },
  };
  const records: RecordEntry[] = [];
  const tracker = new Tracker({ hostVersion: "2", intervalMs: 60_000, log: () => {}, userAgent: (_, model) => model ?? "none",
    getSession: async id => sessions[id] as SessionInfo,
    resolveMetadata: async (directory, file) => ({ entity: file ?? "OpenCode", type: file ? "file" : "app", project: directory === rootDir ? "root-project" : "child-project", project_root_count: 42 }),
    emit: async record => { records.push(record); },
  });
  for (const id of ["parent", "child", "nested"]) {
    const location = sessions[id]!.location;
    await tracker.event({ ...start(`start-${id}`), location, data: { sessionID: id } });
    await tracker.event({ ...step(`step-${id}`, `m-${id}`, `model-${id}`, 2_000), location, data: { ...step("x", `m-${id}`, `model-${id}`, 2_000).data, sessionID: id } });
    await tracker.event({ ...endStep(`end-${id}`, `m-${id}`, 3_000), location, data: { ...endStep("x", `m-${id}`, 3_000).data, sessionID: id } });
  }
  const location = sessions.nested!.location;
  await tracker.event({ ...declared("nested-decl", "edit"), location, data: { ...declared("x", "edit").data, sessionID: "nested" } });
  await tracker.event({ ...called("nested-call"), location, data: { ...called("x").data, sessionID: "nested" } });
  await tracker.event({ ...success("nested-write"), location, data: { ...success("x").data, sessionID: "nested" } });
  assert.ok(records.length >= 8);
  assert.ok(records.every(r => r.heartbeat.project === "root-project"));
  const nested = records.find(r => r.id === "event:nested-write:0")!.heartbeat;
  assert.equal(nested.entity, resolve(nestedDir, "a.ts"));
  assert.equal(nested.ai_session, "nested");
  assert.equal(nested.project_root_count, undefined);
  const usage = records.find(r => r.id === "event:end-child:0")!.heartbeat;
  assert.equal(usage.ai_model, "model-child");
  assert.equal(usage.ai_input_tokens, 105); assert.equal(usage.ai_cached_input_tokens, 40); assert.equal(usage.ai_output_tokens, 23);
  assert.equal(records.find(r => r.id === "event:start-parent:0")!.heartbeat.project_root_count, 42);
});

test("root lookup and privacy gates fail closed, including cycles and hidden child project", async () => {
  const childDir = resolve("private-child"), rootDir = resolve("private-root");
  for (const scenario of ["lookup", "cycle", "root-excluded", "child-excluded", "child-hidden", "root-hidden"]) {
    const records: RecordEntry[] = [];
    const tracker = new Tracker({ hostVersion: "2", intervalMs: 60_000, log: () => {}, userAgent: () => "agent",
      getSession: async id => {
        if (id === "child") return { id, parentID: "parent", location: { directory: childDir } } as SessionInfo;
        if (scenario === "lookup") throw new Error("unavailable");
        return { id, parentID: scenario === "cycle" ? "child" : undefined, location: { directory: rootDir } } as SessionInfo;
      },
      resolveMetadata: async (directory, file) => {
        if ((scenario === "root-excluded" && directory === rootDir) || (scenario === "child-excluded" && directory === childDir)) return undefined;
        return { entity: file ?? "OpenCode", type: file ? "file" : "app", project: (scenario === "child-hidden" && directory === childDir) || (scenario === "root-hidden" && directory === rootDir) ? "HIDDEN" : "visible" };
      },
      emit: async entry => { records.push(entry); },
    });
    await tracker.event({ ...start(`start-${scenario}`), location: { directory: childDir }, data: { sessionID: "child" } });
    if (scenario.endsWith("hidden")) assert.equal(records[0]?.heartbeat.project, "HIDDEN");
    else assert.equal(records.length, 0, scenario);
  }
});

test("child file privacy is checked before applying root project", async () => {
  const childDir = resolve("child-privacy"), rootDir = resolve("root-privacy");
  const records: RecordEntry[] = [];
  const tracker = new Tracker({ hostVersion: "2", intervalMs: 60_000, log: () => {}, userAgent: () => "agent",
    getSession: async id => ({ id, ...(id === "child" ? { parentID: "parent" } : {}), location: { directory: id === "child" ? childDir : rootDir } }) as SessionInfo,
    resolveMetadata: async (directory, file) => file ? undefined : { entity: "OpenCode", type: "app", project: directory === rootDir ? "root" : "child" },
    emit: async entry => { records.push(entry); },
  });
  const location = { directory: childDir };
  await tracker.event({ ...start("start"), location, data: { sessionID: "child" } });
  await tracker.event({ ...declared("decl", "edit"), location, data: { ...declared("x", "edit").data, sessionID: "child" } });
  await tracker.event({ ...called("call"), location, data: { ...called("x").data, sessionID: "child" } });
  await tracker.event({ ...success("write"), location, data: { ...success("x").data, sessionID: "child" } });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.heartbeat.project, "root");
});

test("heartbeats use the final model ID segment and retain the provider separately", async () => {
  const { tracker, records } = setup();
  await tracker.event(start());
  await tracker.event(step("s1", "m1", "omniroute/cc/claude-fable-5", 2_000));
  await tracker.event(endStep("e1", "m1", 3_000));
  assert.equal(records.at(-1)?.heartbeat.ai_model, "claude-fable-5");
  assert.equal(records.at(-1)?.heartbeat.user_agent, "2.6.6:claude-fable-5");
  assert.equal(records.at(-1)?.modelProvider, "provider");
});

const job = (id: string, at: number, status: "running" | "completed", extra: Record<string, unknown> = {}): OpenCodeEvent => ({
  id, created: at, type: "experimental.job.updated", location: { directory: root },
  data: { info: { kind: "shell", id: "job1", sessionID: "s", status, time: { started: 1_000 }, shellID: "sh1", command: "npm test", ...extra } },
} as OpenCodeEvent);

test("background work keeps reporting after the turn ends, then stops when it finishes", async () => {
  const { tracker, records } = setup();
  await tracker.event(start());
  await tracker.event(job("bg", 2_000, "running"));
  const ended: SessionExecutionSucceeded = { ...base("end", 3_000), type: "session.execution.succeeded", data: { sessionID: "s" } };
  await tracker.event(ended);
  const before = records.length;
  // Twenty minutes of a background shell with no events: still active (the old stale cut-off was 5 minutes).
  for (let t = 63_000; t <= 1_203_000; t += 60_000) await tracker.tick(t);
  assert.equal(records.length - before, 20, "one heartbeat per interval while the job runs");
  await tracker.event(job("done", 1_230_000, "completed"));
  const atEnd = records.length;
  assert.equal(records.at(-1)?.id, "event:done:0", "the finish is marked");
  await tracker.tick(1_400_000); await tracker.tick(1_500_000);
  assert.equal(records.length, atEnd, "nothing after the job finished");
});

test("a background job started by an idle session reports on its own", async () => {
  const { tracker, records } = setup();
  await tracker.event(job("bg", 1_000, "running"));
  await tracker.tick(61_000); await tracker.tick(121_000);
  assert.deepEqual(records.map(r => r.heartbeat.time), [1, 61, 121]);
  await tracker.event(job("done", 130_000, "completed"));
  assert.equal(records.length, 4);
});

test("persistent processes and subagent jobs don't count as background work", async () => {
  const { tracker, records } = setup();
  await tracker.event(job("srv", 1_000, "running", { persistent: true }));
  await tracker.event({ ...job("sub", 1_000, "running"), data: { info: { kind: "subagent", id: "j2", sessionID: "s", status: "running", time: { started: 1_000 }, childSessionID: "c", agent: "a", description: "d" } } } as OpenCodeEvent);
  await tracker.tick(61_000); await tracker.tick(400_000);
  assert.equal(records.length, 0);
});

test("a long-running tool call stays active past the stale limit", async () => {
  const { tracker, records } = setup();
  await tracker.event(start());
  await tracker.event(declared("decl", "shell")); await tracker.event(called("call"));
  const before = records.length;
  for (let t = 64_000; t <= 904_000; t += 60_000) await tracker.tick(t);
  assert.equal(records.length - before, 15, "a 15 minute build keeps the session active");
});

test("short overlapping jobs report their boundaries even between timer ticks", async () => {
  const { tracker, records } = setup();
  await tracker.event(job("bg", 1_000, "running"));
  await tracker.event(job("again", 1_100, "running"));
  await tracker.event(job("second", 1_200, "running", { id: "job2", shellID: "sh2" }));
  await tracker.event(job("done", 2_000, "completed"));
  await tracker.event(job("failed", 3_000, "completed", { id: "job2", shellID: "sh2", status: "error" }));
  await tracker.tick(61_000);
  assert.deepEqual(records.map(r => r.heartbeat.time), [1, 3]);
  assert.doesNotMatch(JSON.stringify(records), /npm test/);
});

test("session shells keep reporting without a job event and stop on exit", async () => {
  const { tracker, records } = setup();
  const shell = { id: "sh1", command: "private", cwd: root, shell: "sh", file: "private", metadata: {}, time: { started: 1_000 } };
  await tracker.event({ ...base("shell", 1_000), type: "session.shell.started", data: { sessionID: "s", shell: { ...shell, status: "running" } } });
  await tracker.event({ ...base("idle", 1_100), type: "session.idle", data: { sessionID: "s" } });
  await tracker.tick(361_000);
  await tracker.event({ ...base("exit", 362_000), type: "session.shell.ended", data: { sessionID: "s", shell: { ...shell, status: "exited" }, output: { output: "private", size: 7, truncated: false, cursor: 7 } } });
  await tracker.tick(500_000);
  assert.deepEqual(records.map(r => r.heartbeat.time), [1, 361, 362]);
  assert.doesNotMatch(JSON.stringify(records), /private/);
});

test("standalone context compaction records activity without a model turn", async () => {
  const { tracker, records } = setup();
  const data = { sessionID: "s", reason: "manual" } as const;
  await tracker.event({ ...base("compact", 1_000), type: "session.compaction.started", data });
  await tracker.tick(61_000);
  await tracker.event({ ...base("compacted", 70_000), type: "session.compaction.ended", data: { ...data, text: "private summary" } });
  await tracker.tick(140_000);
  assert.deepEqual(records.map(r => r.heartbeat.time), [1, 61, 70]);
  assert.doesNotMatch(JSON.stringify(records), /private summary/);
});
