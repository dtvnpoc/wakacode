export interface DisplayStatus {
  tracking: 'starting' | 'disabled' | 'ready' | 'error';
  delivery: 'idle' | 'syncing' | 'synced' | 'retrying';
  pending: number;
  lastSync: number | null;
  project: string | null;
  allTimeSeconds: number | null;
  allTimeState: 'loading' | 'ready' | 'unavailable' | 'stale';
  allTimeUpdatedAt: number | null;
  models: { name: string; provider?: string; steps: number }[];
}

export function parseStatus(value: unknown): DisplayStatus | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const label = (s: unknown) => typeof s === 'string' && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
  if (!['starting', 'disabled', 'ready', 'error'].includes(String(v.tracking)) ||
      !['idle', 'syncing', 'synced', 'retrying'].includes(String(v.delivery)) ||
      !['loading', 'ready', 'unavailable', 'stale'].includes(String(v.allTimeState))) return;
  if (!number(v.pending) || !Number.isSafeInteger(v.pending) || (v.project !== null && !label(v.project))) return;
  for (const key of ['lastSync', 'allTimeSeconds', 'allTimeUpdatedAt']) if (v[key] !== null && !number(v[key])) return;
  if (!Array.isArray(v.models) || v.models.length > 50 || !v.models.every(m => m && typeof m === 'object' && label(m.name) && (m.provider === undefined || (typeof m.provider === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(m.provider))) && number(m.steps) && Number.isSafeInteger(m.steps))) return;
  return v as unknown as DisplayStatus;
}
export function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
export function title(s: DisplayStatus | undefined, unavailable: boolean): string {
  if (unavailable) return 'WakaCode: unavailable';
  if (!s || s.tracking === 'starting') return 'WakaCode: loading';
  if (s.tracking === 'disabled') return 'WakaCode: off';
  if (s.tracking === 'error') return 'WakaCode: error';
  if (s.delivery === 'retrying') return 'WakaCode: retrying';
  if (s.delivery === 'syncing') return 'WakaCode: syncing';
  if (s.allTimeSeconds !== null && (s.allTimeState === 'ready' || s.allTimeState === 'stale')) return `WakaCode: ${duration(s.allTimeSeconds)}${s.allTimeState === 'stale' ? ' (stale)' : ' total'}`;
  return s.pending ? `WakaCode: ${s.pending} queued` : 'WakaCode: ready';
}
export function allTime(s: DisplayStatus | undefined, unavailable?: boolean): string {
  if (unavailable) return 'Unavailable';
  if (!s || s.allTimeState === 'loading') return 'Loading…';
  if (s.allTimeSeconds === null || s.allTimeState === 'unavailable') return 'Unavailable';
  return `${duration(s.allTimeSeconds)}${s.allTimeState === 'stale' ? ' (stale)' : ''}`;
}
export function relativeTime(ms: number | null, now = Date.now()): string {
  if (ms === null) return 'Not yet';
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}
export function lastSync(s: DisplayStatus): string {
  return relativeTime(s.lastSync);
}
export function allModels(s: DisplayStatus) {
  const shorten = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + '…' : value;
  return s.models.slice().sort((a,b) => b.steps - a.steps || a.name.localeCompare(b.name) || (a.provider ?? '').localeCompare(b.provider ?? '')).map(m => ({
    key: JSON.stringify([m.name, m.provider]),
    name: m.provider ? `${shorten(m.name, 32)} (${shorten(m.provider, 20)})` : shorten(m.name, 32),
    steps: m.steps,
  }));
}
export function topModels(s: DisplayStatus) {
  return allModels(s).slice(0,5);
}
