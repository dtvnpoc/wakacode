import type { SessionRequestKind } from '@opencode/plugin/promise/session';

type Scope = { sessionID: string; model: { providerID: string; id: string }; agent: string; kind: SessionRequestKind };
type Observation = { session: string; provider: string; model: string; agent: string; at: number; phase: 'request' | 'response'; resolved?: string; consumed?: boolean };
type Step = { model: { providerID: string; id: string }; agent: string; started: number; firstOutput: number };

/** A bounded journal, since HTTP hooks can run ahead of the durable event consumer. */
export class RoutedModels {
  private observations: Observation[] = [];
  private watermark: number;
  private lastClock: number;
  constructor(now = Date.now(), private readonly capacity = 4096) {
    this.watermark = this.lastClock = now;
  }
  reset(now = Date.now()) {
    this.observations = [];
    this.watermark = Math.max(this.watermark, this.lastClock, now);
    this.lastClock = now;
  }
  private observe(event: Scope, phase: Observation['phase'], at: number, resolved?: string) {
    if (event.kind !== 'primary' || event.model.providerID !== 'omniroute') return;
    if (at < this.lastClock) this.reset(at);
    this.lastClock = at;
    this.observations.push({ session: event.sessionID, provider: event.model.providerID, model: event.model.id, agent: event.agent, at, phase, resolved });
    if (this.observations.length > this.capacity) {
      const removed = this.observations.shift()!;
      this.watermark = Math.max(this.watermark, removed.at);
    }
  }
  request(event: Scope, at = Date.now()) { this.observe(event, 'request', at); }
  response(event: Scope & { response: Response }, at = Date.now()) {
    const value = event.response.ok ? event.response.headers.get('x-omniroute-model') : null;
    const resolved = value && /^[\w.-]+(?:\/[\w.-]+)?$/.test(value) && value.length <= 100 ? value : undefined;
    this.observe(event, 'response', at, resolved);
  }
  /** Metadata is best-effort: require a single request/response within the step's host timestamps. */
  resolve(session: string, step: Step, ended: number): string | undefined {
    if (step.model.providerID !== 'omniroute') return;
    const { started, firstOutput } = step;
    if (!Number.isFinite(started) || !Number.isFinite(firstOutput) || !Number.isFinite(ended) || started <= this.watermark || firstOutput < started || ended < firstOutput) return;
    const candidates = this.observations.filter(o => o.session === session && o.at >= started && o.at <= ended);
    // Retain consumed observations until bounded eviction: overlapping windows must not manufacture uniqueness.
    const reused = candidates.some(o => o.consumed);
    for (const candidate of candidates) candidate.consumed = true;
    if (reused || candidates.length !== 2) return;
    const [request, response] = candidates;
    if (!request || !response || request.phase !== 'request' || response.phase !== 'response' || request.at === started || response.at === ended || response.at > firstOutput || request.at > response.at) return;
    if (!candidates.every(o => o.provider === step.model.providerID && o.model === step.model.id && o.agent === step.agent)) return;
    return response.resolved;
  }
}
