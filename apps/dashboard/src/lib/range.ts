import type { TimeWindow } from './api';

export type RangeKey = '24h' | '7d' | '30d' | '90d';

export const RANGES: Array<{ key: RangeKey; label: string; hours: number }> = [
  { key: '24h', label: 'Last 24 hours', hours: 24 },
  { key: '7d', label: 'Last 7 days', hours: 24 * 7 },
  { key: '30d', label: 'Last 30 days', hours: 24 * 30 },
  { key: '90d', label: 'Last 90 days', hours: 24 * 90 },
];

export const isRangeKey = (value: string | null): value is RangeKey => RANGES.some((r) => r.key === value);

export const browserTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/**
 * The window is computed once per (range, minute) so that query keys stay stable while a page is open
 * (a window that moved every second would refetch forever). `to` is floored to the minute.
 */
export function windowFor(key: RangeKey, nowMs: number = Date.now(), tz: string = browserTimeZone()): TimeWindow {
  const hours = RANGES.find((r) => r.key === key)?.hours ?? 24 * 7;
  const to = Math.floor(nowMs / 60_000) * 60_000 + 60_000; // include the current minute (half-open range)
  return { from: new Date(to - hours * 3_600_000).toISOString(), to: new Date(to).toISOString(), tz };
}

export const intervalFor = (key: RangeKey): 'hour' | 'day' => (key === '24h' ? 'hour' : 'day');
