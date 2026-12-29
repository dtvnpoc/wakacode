import { isAbsolute, resolve } from "node:path";
import { safeProvider, resolveModel } from "./model-route.js";
/** Background or long-running work keeps a session active, but never longer than this without any event. */
const BUSY_LIMIT_MS = 2 * 60 * 60_000;
const key = (message, call) => JSON.stringify([message, call]);
const count = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
/** Projects V2 events without retaining prompt, diff, tool input, or output text.
 * Use app heartbeats unless a real file is known; duration support for app
 * entities depends on the backend version.
 */
export class Tracker {
    sessions = new Map();
    seen = new Set();
    emitted = new Set();
    staleMs;
    remember(set, value) {
        set.add(value);
        if (set.size > 20_000)
            set.delete(set.values().next().value);
    }
    options;
    constructor(options) {
        this.options = options;
        if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0)
            throw new Error("intervalMs must be positive");
        this.staleMs = Math.max(options.intervalMs * 2, 5 * 60_000);
    }
    reset() { this.sessions.clear(); }
    state(id) {
        let state = this.sessions.get(id);
        if (!state) {
            state = { running: false, lastActivity: 0, anchor: "", steps: new Map(), tools: new Map(), waits: new Set(), prompts: new Map(), jobs: new Set() };
            if (this.sessions.size >= 2_000)
                this.sessions.delete(this.sessions.keys().next().value);
            this.sessions.set(id, state);
        }
        return state;
    }
    async directory(id, state, location) {
        if (location?.directory && isAbsolute(location.directory)) {
            if (state.directory && state.directory !== location.directory)
                state.file = undefined;
            return state.directory = location.directory;
        }
        if (state.directory)
            return state.directory;
        try {
            const info = await this.options.getSession(id);
            if (info.id === id && isAbsolute(info.location.directory))
                return state.directory = info.location.directory;
        }
        catch {
            this.options.log("Unable to resolve session location; activity skipped.");
        }
        return undefined;
    }
    // Never infer ancestry from the current event location: that location belongs
    // to the child. Fail closed if the chain is unavailable, cyclic, or too deep.
    async rootDirectory(session, state) {
        const visited = new Set();
        let id = session;
        try {
            for (let depth = 0; depth < 32; depth++) {
                if (visited.has(id))
                    break;
                visited.add(id);
                const info = await this.options.getSession(id);
                if (!info || info.id !== id)
                    break;
                if (!info.parentID) {
                    const directory = id === session ? state.directory : info.location?.directory;
                    if (directory && isAbsolute(directory))
                        return { directory, child: id !== session };
                    break;
                }
                id = info.parentID;
            }
        }
        catch { /* unavailable ancestry must not expose an incorrectly grouped project */ }
        this.options.log("Unable to resolve session ancestry; activity skipped.");
        return undefined;
    }
    async record(id, session, state, time, extra = {}, file = state.file, modelProvider) {
        if (this.emitted.has(id))
            return true;
        if (!state.directory || !Number.isFinite(time))
            return false;
        const root = await this.rootDirectory(session, state);
        if (!root)
            return false;
        const resolved = await this.options.resolveMetadata(state.directory, file);
        if (!resolved)
            return false;
        const metadata = { ...resolved };
        if (root.child) {
            const rootMetadata = await this.options.resolveMetadata(root.directory);
            if (!rootMetadata || !rootMetadata.project)
                return false;
            // A child's hidden project must never become visible through its parent.
            metadata.project = metadata.project === "HIDDEN" || rootMetadata.project === "HIDDEN" ? "HIDDEN" : rootMetadata.project;
            delete metadata.project_root_count;
        }
        const model = (Object.hasOwn(extra, "ai_model") ? extra.ai_model : state.model)?.split("/").at(-1);
        const heartbeat = {
            ...metadata, category: "ai coding", time: time / 1000,
            ai_session: session,
            ...(this.options.subscriptionPlan ? { ai_subscription_plan: this.options.subscriptionPlan } : {}),
            ...extra, ai_model: model, user_agent: this.options.userAgent(this.options.hostVersion, model || undefined),
        };
        if (!model)
            delete heartbeat.ai_model;
        await this.options.emit({ id, heartbeat, ...(modelProvider ? { modelProvider } : {}) });
        this.remember(this.emitted, id);
        return true;
    }
    async pulse(eventID, session, state, time) {
        if (await this.record(`event:${eventID}:0`, session, state, time))
            state.lastHeartbeat = time;
    }
    async background(eventID, session, state, now, id, running) {
        const foreground = state.running && !state.waits.size;
        if (running) {
            const starting = !foreground && !state.jobs.size;
            state.jobs.add(id);
            if (state.jobs.size > 1_000)
                state.jobs.delete(state.jobs.values().next().value);
            state.lastActivity = now;
            if (starting) {
                state.anchor = eventID;
                state.lastHeartbeat = undefined;
                await this.pulse(eventID, session, state, now);
            }
        }
        else if (state.jobs.delete(id)) {
            state.lastActivity = now;
            if (!foreground && !state.jobs.size && state.lastHeartbeat !== undefined && now > state.lastHeartbeat)
                await this.pulse(eventID, session, state, now);
        }
    }
    async event(event) {
        if (event.type === "server.connected")
            return;
        if (this.seen.has(event.id))
            return;
        // RPC's open-ended type prevents discriminated union narrowing, so use the
        // SDK's concrete event union after rejecting that namespace.
        if (event.type.startsWith("rpc."))
            return;
        const e = event;
        if (!("sessionID" in e.data) && e.type !== "form.created" && e.type !== "experimental.job.updated")
            return;
        const session = e.type === "form.created" ? e.data.form.sessionID
            : e.type === "experimental.job.updated" ? e.data.info.sessionID
                : e.data.sessionID;
        if (typeof session !== "string" || !session)
            return;
        const state = this.state(session);
        const now = e.created;
        await this.directory(session, state, e.type === "session.moved" ? e.data.location : e.location);
        switch (e.type) {
            case "session.execution.started":
                state.running = true;
                state.anchor = e.id;
                state.lastActivity = now;
                state.lastHeartbeat = undefined;
                state.file = undefined;
                if (!state.waits.size)
                    await this.pulse(e.id, session, state, now);
                break;
            case "session.execution.succeeded":
            case "session.execution.failed":
            case "session.execution.interrupted":
            case "session.idle":
                if (state.running && !state.waits.size && now - state.lastActivity <= this.staleMs && state.lastHeartbeat !== undefined && now > state.lastHeartbeat)
                    await this.pulse(e.id, session, state, now);
                state.running = false;
                state.waits.clear();
                state.tools.clear();
                state.steps.clear();
                break;
            case "session.deleted":
                this.sessions.delete(session);
                break;
            case "session.compaction.started":
            case "session.compaction.ended":
            case "session.compaction.failed":
                // Manual compaction can run without an execution. Automatic compaction
                // belongs to its turn and must not keep an interrupted turn alive.
                if (e.data.reason === "manual")
                    await this.background(e.id, session, state, now, "compaction", e.type === "session.compaction.started");
                else if (state.running)
                    state.lastActivity = now;
                break;
            case "session.shell.started":
            case "session.shell.ended":
                await this.background(e.id, session, state, now, `shell:${e.data.shell.id}`, e.type === "session.shell.started");
                break;
            case "experimental.job.updated": {
                const job = e.data.info;
                // Session shell and job notifications can describe the same process.
                if (job.kind === "subagent" || (job.kind === "shell" && job.persistent))
                    break;
                const id = job.kind === "shell" ? `shell:${job.shellID}` : `job:${job.id}`;
                await this.background(e.id, session, state, now, id, job.status === "running");
                break;
            }
            case "session.tool.progress":
                if (state.running)
                    state.lastActivity = now;
                break;
            case "session.moved":
                state.file = undefined;
                break;
            case "session.model.selected":
                state.model = e.data.model.id;
                break;
            case "session.status":
                if (e.data.status.type === "idle") {
                    state.running = false;
                    state.waits.clear();
                }
                break;
            case "session.inbox.enqueued":
                if (e.data.item.type === "user")
                    state.prompts.set(e.data.inboxID, [...e.data.item.payload.text].length);
                if (state.prompts.size > 1_000)
                    state.prompts.delete(state.prompts.keys().next().value);
                break;
            case "session.inbox.cancelled":
                state.prompts.delete(e.data.inboxID);
                break;
            case "session.inbox.delivered": {
                const length = state.prompts.get(e.data.inboxID);
                if (length !== undefined) {
                    await this.record(`event:${e.id}:0`, session, state, now, { ai_prompt_length: length });
                    state.prompts.delete(e.data.inboxID);
                }
                break;
            }
            case "session.step.started":
                state.steps.set(e.data.assistantMessageID, { model: e.data.model, agent: e.data.agent, started: e.data.started, firstOutput: now });
                state.model = e.data.model.id;
                if (state.steps.size > 1_000)
                    state.steps.delete(state.steps.keys().next().value);
                if (state.running)
                    state.lastActivity = now;
                break;
            case "session.step.failed":
                state.steps.delete(e.data.assistantMessageID);
                break;
            case "session.step.ended": {
                const tokens = e.data.tokens;
                const step = state.steps.get(e.data.assistantMessageID);
                const route = step && resolveModel(e.location, { ...step, sessionID: session, messageID: e.data.assistantMessageID, eventID: e.id, ended: now });
                // A route without upstream provider metadata must not borrow the router name.
                const model = step && (route?.model ?? step.model.id);
                const provider = route ? route.provider : step && safeProvider(step.model.providerID);
                const input = count(tokens.input), write = count(tokens.cache.write), read = count(tokens.cache.read);
                const output = count(tokens.output), reasoning = count(tokens.reasoning);
                await this.record(`event:${e.id}:0`, session, state, now, {
                    ai_model: model,
                    ...(input !== undefined && write !== undefined && count(input + write) !== undefined ? { ai_input_tokens: input + write } : {}),
                    ...(read !== undefined ? { ai_cached_input_tokens: read } : {}),
                    ...(output !== undefined && reasoning !== undefined && count(output + reasoning) !== undefined ? { ai_output_tokens: output + reasoning } : {}),
                }, state.file, provider);
                state.steps.delete(e.data.assistantMessageID);
                if (state.running)
                    state.lastActivity = now;
                break;
            }
            case "session.tool.input.started":
                state.tools.set(key(e.data.assistantMessageID, e.data.id), { name: e.data.name, called: false });
                if (state.tools.size > 1_000)
                    state.tools.delete(state.tools.keys().next().value);
                if (state.running)
                    state.lastActivity = now;
                break;
            case "session.tool.called": {
                const tool = state.tools.get(key(e.data.assistantMessageID, e.data.id));
                if (tool) {
                    tool.called = true;
                    if (tool.name === "read") {
                        const input = object(e.data.input);
                        const file = input?.filePath ?? input?.path;
                        if (typeof file === "string" && file && !file.includes("\0") && !/^[a-z]+:\/\//i.test(file))
                            tool.file = file;
                    }
                }
                if (state.running)
                    state.lastActivity = now;
                break;
            }
            case "session.tool.success": {
                const toolKey = key(e.data.assistantMessageID, e.data.id);
                const tool = state.tools.get(toolKey);
                if (tool?.called && tool.name === "read" && tool.file && state.directory) {
                    const absolute = resolve(state.directory, tool.file);
                    if (await this.record(`event:${e.id}:0`, session, state, now, { is_write: false, ai_model: state.steps.get(e.data.assistantMessageID)?.model.id }, absolute))
                        state.file = absolute;
                }
                if (tool?.called && ["write", "edit", "patch", "apply_patch"].includes(tool.name) && state.directory) {
                    const metadata = e.data.metadata;
                    const diffs = Array.isArray(metadata?.files) ? metadata.files : metadata?.filediff ? [metadata.filediff] : [];
                    for (let index = 0; index < diffs.length; index++) {
                        const diff = object(diffs[index]);
                        const file = diff?.file ?? diff?.filePath;
                        if (typeof file !== "string" || !file || file.includes("\0") || /^[a-z]+:\/\//i.test(file))
                            continue;
                        const additions = count(diff?.additions), deletions = count(diff?.deletions);
                        if (additions === undefined || deletions === undefined)
                            continue;
                        const absolute = resolve(state.directory, file);
                        const model = state.steps.get(e.data.assistantMessageID)?.model.id;
                        const ok = await this.record(`event:${e.id}:${index}`, session, state, now, {
                            ai_model: model, is_write: true, line_additions: additions, line_deletions: deletions,
                            ai_line_changes: additions - deletions,
                        }, absolute);
                        if (ok)
                            state.file = absolute;
                    }
                }
                state.tools.delete(toolKey);
                if (state.running)
                    state.lastActivity = now;
                break;
            }
            case "session.tool.failed":
                state.tools.delete(key(e.data.assistantMessageID, e.data.id));
                if (state.running)
                    state.lastActivity = now;
                break;
            case "permission.asked":
            case "form.created": {
                const wait = e.type === "permission.asked" ? `permission:${e.data.id}` : `form:${e.data.form.id}`;
                if (state.running && !state.waits.size && now - state.lastActivity <= this.staleMs && state.lastHeartbeat !== undefined && now > state.lastHeartbeat)
                    await this.pulse(e.id, session, state, now);
                state.waits.add(wait);
                if (state.waits.size > 1_000) {
                    state.running = false;
                    state.waits.clear();
                }
                break;
            }
            case "permission.replied":
            case "form.replied":
            case "form.cancelled": {
                const wait = e.type === "permission.replied" ? `permission:${e.data.requestID}` : `form:${e.data.id}`;
                const had = state.waits.delete(wait);
                if (had && !state.waits.size && state.running) {
                    state.lastActivity = now;
                    await this.pulse(e.id, session, state, now);
                }
                break;
            }
            default: break;
        }
        this.remember(this.seen, e.id);
    }
    async tick(now = Date.now()) {
        for (const [session, state] of this.sessions) {
            const working = state.running && !state.waits.size;
            if ((!working && !state.jobs.size) || now < state.lastActivity)
                continue;
            // A tool that is still executing (a long build or test run) or background work emits no
            // events while it runs; it stays active up to BUSY_LIMIT_MS instead of going stale.
            const busy = state.jobs.size > 0 || (working && [...state.tools.values()].some(tool => tool.called));
            if (now - state.lastActivity > (busy ? BUSY_LIMIT_MS : this.staleMs))
                continue;
            if (state.lastHeartbeat !== undefined && now - state.lastHeartbeat < this.options.intervalMs)
                continue;
            if (await this.record(`tick:${state.anchor}:${now}`, session, state, now))
                state.lastHeartbeat = now;
        }
    }
}
