import type { RecordEntry } from './types.ts';

export interface TransportConfig { apiKey: string; apiUrl: string; machine?: string; offline: boolean; debug?: boolean; privacyFingerprint?: string }
export type Delivery = { id: string; outcome: 'ack' | 'drop' | 'retry'; retryAfterMs?: number };

/** Send at most 25 records. Unknown or missing responses are always retried. */
export async function sendHeartbeats(config: TransportConfig, entries: RecordEntry[], fetcher: typeof fetch = fetch): Promise<Delivery[]> {
  if (entries.length > 25) throw new Error('Heartbeat batch exceeds 25');
  if (!entries.length) return [];
  const base = new URL(config.apiUrl);
  if (base.username || base.password || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) throw new Error('API URL must use HTTPS or loopback HTTP without credentials');
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/users/current/heartbeats.bulk`;
  base.search = ''; base.hash = '';
  const retry = (retryAfterMs?: number): Delivery[] => entries.map(({ id }) => ({ id, outcome: 'retry', retryAfterMs }));
  try {
    const response = await fetcher(base, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Basic ${Buffer.from(config.apiKey).toString('base64')}`, 'Content-Type': 'application/json', 'User-Agent': entries[0]?.heartbeat.user_agent || 'wakacode/0.1.0', ...(config.machine ? { 'X-Machine-Name': config.machine } : {}) },
      body: JSON.stringify(entries.map(entry => entry.heartbeat)),
    });
    const header = response.headers.get('retry-after');
    const seconds = header === null ? NaN : Number(header);
    const date = header === null ? NaN : Date.parse(header);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - Date.now() : undefined;
    const retryAfterMs = delay === undefined ? undefined : Math.max(0, Math.min(delay, 3600000));
    if (!response.ok) {
      // Batch failures may be caused by credentials, endpoint configuration, or
      // a single bad record. Never discard records without per-item evidence.
      return retry(retryAfterMs);
    }
    let body: unknown;
    try { body = await response.json(); } catch { return retry(); }
    const responses = typeof body === 'object' && body !== null && 'responses' in body ? (body as { responses: unknown }).responses : undefined;
    if (!Array.isArray(responses)) return retry();
    return entries.map(({ id }, index) => {
      const item: unknown = responses[index];
      const status = Array.isArray(item) ? item[1] : undefined;
      if (typeof status !== 'number' || !Number.isInteger(status)) return { id, outcome: 'retry' };
      if (status >= 200 && status < 300) return { id, outcome: 'ack' };
      if (status === 400 || status === 422) return { id, outcome: 'drop' };
      return { id, outcome: 'retry', retryAfterMs };
    });
  } catch { return retry(); }
}
