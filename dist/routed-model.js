const MODEL = /^[\w.-]+(?:\/[\w.-]+)?$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Bounded display identifier; rejects anything that could carry a URL, path, whitespace or credential-like punctuation. */
export const safeProvider = (value) => typeof value === 'string' && PROVIDER.test(value) ? value : undefined;
/** Placeholder names gateways emit in SSE frames; they are never a routed model. */
const PLACEHOLDERS = new Set(['keepalive', 'ping', 'heartbeat', 'null', 'undefined']);
const MAX_EVENT = 64 * 1024;
/** Oversized events are skipped unchecked (completion frames can embed whole outputs). A stream past MAX_SCAN is unverifiable, so it fails closed. */
const MAX_SCAN = 8 * 1024 * 1024;
const wrapped = new WeakSet();
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isReal = (value, alias) => typeof value === 'string' && value.length <= 100 && MODEL.test(value) && value.toLowerCase() !== alias.toLowerCase() && !PLACEHOLDERS.has(value.toLowerCase());
/**
 * Incremental SSE scanner. Retains only a partial line, one bounded event and the observed identifiers; never content.
 * `update(undefined)` signals a conflict, after which scanning stops.
 */
export class StreamScan {
    alias;
    update;
    decoder = new TextDecoder();
    line = '';
    data = '';
    skipLine = false;
    skipEvent = false;
    scanned = 0;
    models = new Set();
    providers = new Set();
    done = false;
    constructor(alias, update) {
        this.alias = alias;
        this.update = update;
    }
    push(chunk) {
        if (this.done)
            return;
        this.scanned += chunk.byteLength;
        this.text(this.decoder.decode(chunk, { stream: true }));
        if (this.scanned > MAX_SCAN) {
            this.stop();
            this.update(undefined);
        }
    }
    end() {
        if (this.done)
            return;
        this.text(this.decoder.decode());
        if (!this.skipLine)
            this.field(this.line);
        this.dispatch();
        this.stop();
    }
    stop() { this.done = true; this.line = this.data = ''; }
    text(text) {
        let start = 0;
        while (!this.done) {
            const end = text.indexOf('\n', start);
            const part = text.slice(start, end < 0 ? undefined : end);
            if (!this.skipLine) {
                if (this.line.length + part.length > MAX_EVENT) {
                    this.skipLine = true;
                    this.skipEvent = true;
                    this.line = '';
                }
                else
                    this.line += part;
            }
            if (end < 0)
                return;
            if (!this.skipLine)
                this.field(this.line);
            this.line = '';
            this.skipLine = false;
            start = end + 1;
        }
    }
    field(raw) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line === '')
            return this.dispatch();
        if (!line.startsWith('data:') || this.skipEvent)
            return;
        const value = line.slice(line.startsWith('data: ') ? 6 : 5);
        if (this.data.length + value.length + 1 > MAX_EVENT) {
            this.skipEvent = true;
            this.data = '';
            return;
        }
        this.data += this.data ? `\n${value}` : value;
    }
    dispatch() {
        const data = this.data;
        this.data = '';
        const skipped = this.skipEvent;
        this.skipEvent = false;
        if (skipped || !data.includes('model'))
            return;
        let value;
        try {
            value = JSON.parse(data);
        }
        catch {
            return;
        }
        if (!isRecord(value))
            return;
        let found = false;
        for (const holder of [value, value.response, value.message]) {
            if (isRecord(holder) && isReal(holder.model, this.alias)) {
                this.models.add(holder.model);
                found = true;
            }
        }
        if (!found)
            return;
        const provider = safeProvider(value.provider);
        if (provider)
            this.providers.add(provider);
        if (this.models.size > 1) {
            this.stop();
            this.update(undefined);
            return;
        }
        const [model] = this.models;
        this.update({ model: model, ...(this.providers.size === 1 ? { provider: [...this.providers][0] } : {}) });
    }
}
/** A bounded journal, since HTTP hooks can run ahead of the durable event consumer. */
export class RoutedModels {
    capacity;
    observations = [];
    watermark;
    lastClock;
    constructor(now = Date.now(), capacity = 4096) {
        this.capacity = capacity;
        this.watermark = this.lastClock = now;
    }
    reset(now = Date.now()) {
        for (const entry of this.observations)
            entry.live = false;
        this.observations = [];
        this.watermark = Math.max(this.watermark, this.lastClock, now);
        this.lastClock = now;
    }
    observe(event, phase, at, resolved, resolvedProvider) {
        if (event.kind !== 'primary' || event.model.providerID !== 'omniroute')
            return;
        if (at < this.lastClock)
            this.reset(at);
        this.lastClock = at;
        const entry = { session: event.sessionID, provider: event.model.providerID, model: event.model.id, agent: event.agent, at, phase, resolved, resolvedProvider, live: true };
        this.observations.push(entry);
        if (this.observations.length > this.capacity) {
            const removed = this.observations.shift();
            removed.live = false;
            this.watermark = Math.max(this.watermark, removed.at);
        }
        return entry;
    }
    request(event, at = Date.now()) { this.observe(event, 'request', at); }
    response(event, at = Date.now()) {
        const { response } = event;
        const ok = response.ok;
        const value = ok ? response.headers.get('x-omniroute-model') : null;
        // An alias header names the combo, not the model behind it, so it is not a proven route.
        const resolved = isReal(value, event.model.id) ? value : undefined;
        // The provider is meaningful only alongside a resolved model; never infer it when the header is absent or unsafe.
        const upstream = resolved ? response.headers.get('x-omniroute-provider') : null;
        const entry = this.observe(event, 'response', at, resolved, safeProvider(upstream));
        if (!entry || resolved || !ok)
            return;
        const type = response.headers.get('content-type') ?? '';
        const body = response.body;
        if (!/^\s*text\/event-stream\b/i.test(type) || !body || body.locked || response.bodyUsed || wrapped.has(response))
            return;
        const scan = new StreamScan(event.model.id, route => {
            // Late chunks may only affect an observation that is still live and not yet claimed by a completed step.
            if (!entry.live || entry.consumed || entry.failed)
                return;
            if (!route) {
                entry.failed = true;
                entry.resolved = entry.resolvedProvider = undefined;
                return;
            }
            entry.resolved = route.model;
            entry.resolvedProvider = route.provider;
        });
        try {
            const passthrough = new TransformStream({
                transform(chunk, controller) {
                    controller.enqueue(chunk);
                    try {
                        if (chunk instanceof Uint8Array)
                            scan.push(chunk);
                    }
                    catch { /* observation must never disturb the stream */ }
                },
                flush() { try {
                    scan.end();
                }
                catch { /* ignore */ } },
            });
            const next = new Response(body.pipeThrough(passthrough), { status: response.status, statusText: response.statusText, headers: response.headers });
            wrapped.add(next);
            event.response = next;
        }
        catch { /* keep the original response untouched */ }
    }
    /** Metadata is best-effort: require a single request/response within the step's host timestamps. */
    /** Returns the resolved model plus the actual upstream provider, when OmniRoute reported a safe one. */
    resolve(session, step, ended) {
        if (step.model.providerID !== 'omniroute')
            return;
        const { started, firstOutput } = step;
        if (!Number.isFinite(started) || !Number.isFinite(firstOutput) || !Number.isFinite(ended) || started <= this.watermark || firstOutput < started || ended < firstOutput)
            return;
        const candidates = this.observations.filter(o => o.session === session && o.at >= started && o.at <= ended);
        // Retain consumed observations until bounded eviction: overlapping windows must not manufacture uniqueness.
        const reused = candidates.some(o => o.consumed);
        for (const candidate of candidates)
            candidate.consumed = true;
        if (reused || candidates.length !== 2)
            return;
        const [request, response] = candidates;
        if (!request || !response || request.phase !== 'request' || response.phase !== 'response' || request.at === started || response.at === ended || response.at > firstOutput || request.at > response.at)
            return;
        if (!candidates.every(o => o.provider === step.model.providerID && o.model === step.model.id && o.agent === step.agent))
            return;
        return response.resolved && !response.failed ? { model: response.resolved, ...(response.resolvedProvider ? { provider: response.resolvedProvider } : {}) } : undefined;
    }
}
