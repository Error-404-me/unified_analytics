import { describe, expect, it } from 'vitest';
import { formatBucket, formatChange, formatDuration, formatPercent, formatRelative, percentChange } from '../src/lib/format';
import { niceMax, linePath } from '../src/components/TimeseriesChart';
import { windowFor, intervalFor } from '../src/lib/range';

describe('format', () => {
  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(59)).toBe('59s');
    expect(formatDuration(125)).toBe('2m 05s');
    expect(formatDuration(3725)).toBe('1h 02m');
  });
  it('formats percentages, with a dash when there is nothing to measure', () => {
    expect(formatPercent(null)).toBe('–');
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatPercent(0.052)).toBe('5.2%');
  });
  it('computes change versus the previous period', () => {
    expect(percentChange(150, 100)).toBe(0.5);
    expect(percentChange(5, 0)).toBeNull();
    expect(formatChange(null)).toBe('no earlier data');
    expect(formatChange(0.5)).toBe('▲ 50%');
    expect(formatChange(-0.034)).toBe('▼ 3.4%');
    expect(formatChange(0)).toBe('no change');
  });
  it('formats relative times', () => {
    const now = Date.parse('2026-12-15T10:00:00Z');
    expect(formatRelative('2026-12-15T09:59:58Z', now)).toBe('just now');
    expect(formatRelative('2026-12-15T09:59:30Z', now)).toBe('30s ago');
    expect(formatRelative('2026-12-15T09:50:00Z', now)).toBe('10m ago');
    expect(formatRelative('2026-12-14T10:00:00Z', now)).toBe('24h ago');
  });
  it('labels buckets from their local time without shifting zones', () => {
    expect(formatBucket('2026-12-15T00:00:00', 'day')).toBe('Dec 15');
    expect(formatBucket('2026-12-15T13:00:00', 'hour')).toBe('Dec 15, 1 PM');
    expect(formatBucket('2026-12-15T00:00:00', 'hour')).toBe('Dec 15, 12 AM');
  });
});

describe('chart math', () => {
  it('picks a nice axis maximum that contains the data', () => {
    for (const v of [0, 1, 3, 7, 18, 99, 1234, 45000]) {
      const { max, ticks } = niceMax(v);
      expect(max).toBeGreaterThanOrEqual(v);
      expect(ticks[0]).toBe(0);
      expect(ticks[ticks.length - 1]).toBe(max);
      expect(ticks.length).toBeLessThanOrEqual(8);
    }
  });
  it('builds an SVG path', () => {
    expect(linePath([1, 2], (i) => i * 10, (v) => v)).toBe('M0.0,1.0 L10.0,2.0');
  });
});

describe('range', () => {
  it('builds a half-open window ending at the next minute', () => {
    const now = Date.parse('2026-12-15T10:00:30Z');
    const w = windowFor('24h', now, 'Asia/Manila');
    expect(w.to).toBe('2026-12-15T10:01:00.000Z');
    expect(w.from).toBe('2026-12-14T10:01:00.000Z');
    expect(w.tz).toBe('Asia/Manila');
  });
  it('uses hourly buckets only for the 24 hour range', () => {
    expect(intervalFor('24h')).toBe('hour');
    expect(intervalFor('7d')).toBe('day');
  });
});
