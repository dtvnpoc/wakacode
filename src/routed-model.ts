import type { SessionRequestKind } from '@opencode/plugin/promise/session';

type Scope = { sessionID: string; model: { providerID: string; id: string }; agent: string; kind: SessionRequestKind };
type Observation = { session: string; provider: string; model: string; agent: string; at: number; phase: 'request' | 'response'; resolved?: string; resolvedProvider?: string; consumed?: boolean };
export type Route = { model: string; provider?: string };
const MODEL = /^[\w.-]+(?:\/[\w.-]+)?$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Bounded display identifier; rejects anything that could carry a URL, path, whitespace or credential-like punctuation. */
export const safeProvider = (value: unknown): string | undefined => typeof value === 'string' && PROVIDER.test(value) ? value : undefined;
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
  private observe(event: Scope, phase: Observation['phase'], at: number, resolved?: string, resolvedProvider?: string) {
    if (event.kind !== 'primary' || event.model.providerID !== 'omniroute') return;
    if (at < this.lastClock) this.reset(at);
    this.lastClock = at;
    this.observations.push({ session: event.sessionID, provider: event.model.providerID, model: event.model.id, agent: event.agent, at, phase, resolved, resolvedProvider });
    if (this.observations.length > this.capacity) {
      const removed = this.observations.shift()!;
      this.watermark = Math.max(this.watermark, removed.at);
    }
  }
  request(event: Scope, at = Date.now()) { this.observe(event, 'request', at); }
  response(event: Scope & { response: Response }, at = Date.now()) {
    const ok = event.response.ok;
    const value = ok ? event.response.headers.get('x-omniroute-model') : null;
    const resolved = value && MODEL.test(value) && value.length <= 100 ? value : undefined;
    // The provider is meaningful only alongside a resolved model; never infer it when the header is absent or unsafe.
    const upstream = resolved && ok ? event.response.headers.get('x-omniroute-provider') : null;
    this.observe(event, 'response', at, resolved, safeProvider(upstream));
  }
  /** Metadata is best-effort: require a single request/response within the step's host timestamps. */
  /** Returns the resolved model plus the actual upstream provider, when OmniRoute reported a safe one. */
  resolve(session: string, step: Step, ended: number): Route | undefined {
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
    return response.resolved ? { model: response.resolved, ...(response.resolvedProvider ? { provider: response.resolvedProvider } : {}) } : undefined;
  }
}
