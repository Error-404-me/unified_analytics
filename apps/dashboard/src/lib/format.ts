const number = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export const formatNumber = (n: number): string => number.format(n);
export const formatCompact = (n: number): string => (Math.abs(n) < 10_000 ? number.format(n) : compact.format(n));

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export const formatPercent = (ratio: number | null): string =>
  ratio === null ? '–' : `${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`;

/** Change versus the previous period. `null` when there is nothing to compare against. */
export function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return (current - previous) / previous;
}

export function formatChange(change: number | null): string {
  if (change === null) return 'no earlier data';
  const pct = Math.abs(change * 100);
  const text = pct < 10 ? pct.toFixed(1) : Math.round(pct).toString();
  if (pct === 0) return 'no change';
  return `${change > 0 ? '▲' : '▼'} ${text}%`;
}

export function formatRelative(iso: string, nowMs: number = Date.now()): string {
  const seconds = Math.round((nowMs - Date.parse(iso)) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export const formatDateTime = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function formatBucket(local: string, interval: 'hour' | 'day'): string {
  // `local` looks like 2026-12-15T13:00:00 (already in the chosen time zone), so parse it by hand.
  const [date = '', time = '00:00'] = local.split('T');
  const [y = 1970, m = 1, d = 1] = date.split('-').map(Number);
  const label = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (interval === 'day') return label;
  const hour = Number(time.slice(0, 2));
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${label}, ${h12} ${hour < 12 ? 'AM' : 'PM'}`;
}
