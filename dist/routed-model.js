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
        this.observations = [];
        this.watermark = Math.max(this.watermark, this.lastClock, now);
        this.lastClock = now;
    }
    observe(event, phase, at, resolved) {
        if (event.kind !== 'primary' || event.model.providerID !== 'omniroute')
            return;
        if (at < this.lastClock)
            this.reset(at);
        this.lastClock = at;
        this.observations.push({ session: event.sessionID, provider: event.model.providerID, model: event.model.id, agent: event.agent, at, phase, resolved });
        if (this.observations.length > this.capacity) {
            const removed = this.observations.shift();
            this.watermark = Math.max(this.watermark, removed.at);
        }
    }
    request(event, at = Date.now()) { this.observe(event, 'request', at); }
    response(event, at = Date.now()) {
        const value = event.response.ok ? event.response.headers.get('x-omniroute-model') : null;
        const resolved = value && /^[\w.-]+(?:\/[\w.-]+)?$/.test(value) && value.length <= 100 ? value : undefined;
        this.observe(event, 'response', at, resolved);
    }
    /** Metadata is best-effort: require a single request/response within the step's host timestamps. */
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
        return response.resolved;
    }
}
