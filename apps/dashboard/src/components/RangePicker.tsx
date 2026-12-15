import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { TimeWindow } from '../lib/api';
import { RANGES, isRangeKey, windowFor, type RangeKey } from '../lib/range';

/** The selected range lives in the URL (?range=7d), so a view can be bookmarked and survives a reload. */
export function useRange(): { key: RangeKey; window: TimeWindow; set: (key: RangeKey) => void } {
  const [params, setParams] = useSearchParams();
  const raw = params.get('range');
  const key: RangeKey = isRangeKey(raw) ? raw : '7d';
  // Recomputed only when the range changes or the page is reloaded: stable query keys.
  const window = useMemo(() => windowFor(key), [key]);
  return {
    key,
    window,
    set: (next) =>
      setParams((prev) => {
        const copy = new URLSearchParams(prev);
        copy.set('range', next);
        return copy;
      }),
  };
}

export function RangePicker({ value, onChange }: { value: RangeKey; onChange: (key: RangeKey) => void }) {
  return (
    <label className="range-picker">
      <span className="sr-only">Date range</span>
      <select value={value} onChange={(e) => onChange(e.target.value as RangeKey)}>
        {RANGES.map((r) => (
          <option key={r.key} value={r.key}>{r.label}</option>
        ))}
      </select>
    </label>
  );
}
