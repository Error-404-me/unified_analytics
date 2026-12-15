import { useId, useMemo, useState } from 'react';
import type { TimeseriesPoint } from '../lib/api';
import { formatBucket, formatNumber } from '../lib/format';

export type Metric = 'visitors' | 'sessions' | 'pageViews' | 'events';

export const METRIC_LABEL: Record<Metric, string> = {
  visitors: 'Visitors',
  sessions: 'Sessions',
  pageViews: 'Page views',
  events: 'Events',
};

/** A "nice" axis maximum (1, 2, 5 × 10ⁿ) with about four gridlines. */
export function niceMax(value: number): { max: number; ticks: number[] } {
  if (value <= 0) return { max: 4, ticks: [0, 1, 2, 3, 4] };
  const rough = value / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  const max = Math.ceil(value / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= max + step / 2; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return { max, ticks };
}

export function linePath(values: number[], x: (i: number) => number, y: (v: number) => number): string {
  return values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
}

interface Props {
  points: TimeseriesPoint[];
  /** The previous period, aligned by position (bucket i of the previous span ↔ bucket i now). */
  previous?: TimeseriesPoint[];
  metric: Metric;
  interval: 'hour' | 'day';
}

const W = 720;
const H = 240;
const PAD = { top: 12, right: 12, bottom: 26, left: 40 };

export function TimeseriesChart({ points, previous, metric, interval }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const clipId = useId();

  const values = useMemo(() => points.map((p) => p[metric]), [points, metric]);
  const prevValues = useMemo(() => (previous ?? []).slice(0, points.length).map((p) => p[metric]), [previous, metric, points.length]);
  const { max, ticks } = useMemo(() => niceMax(Math.max(0, ...values, ...prevValues)), [values, prevValues]);

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;

  if (points.length === 0) return <p className="muted">No data in this range yet.</p>;

  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const line = linePath(values, x, y);
  const area = `${line} L${x(points.length - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`;
  const total = values.reduce((a, b) => a + b, 0);
  const hovered = hover === null ? null : points[hover];

  const onMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * W;
    const ratio = (px - PAD.left) / innerW;
    setHover(Math.min(points.length - 1, Math.max(0, Math.round(ratio * (points.length - 1)))));
  };

  return (
    <div className="chart">
      <div className="chart-head">
        <div className="legend">
          <span className="legend-item"><i className="swatch swatch-line" /> This period</span>
          {prevValues.length > 0 && <span className="legend-item"><i className="swatch swatch-dash" /> Previous period</span>}
        </div>
        <button type="button" className="link-button" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? 'View as chart' : 'View as table'}
        </button>
      </div>

      {asTable ? (
        <div className="table-wrap">
          <table className="data-table">
            <caption className="sr-only">{METRIC_LABEL[metric]} over time</caption>
            <thead>
              <tr>
                <th scope="col">{interval === 'hour' ? 'Hour' : 'Day'}</th>
                <th scope="col" className="num">{METRIC_LABEL[metric]}</th>
                {prevValues.length > 0 && <th scope="col" className="num">Previous period</th>}
              </tr>
            </thead>
            <tbody>
              {points.map((p, i) => (
                <tr key={p.start}>
                  <th scope="row">{formatBucket(p.local, interval)}</th>
                  <td className="num">{formatNumber(p[metric])}</td>
                  {prevValues.length > 0 && <td className="num">{formatNumber(prevValues[i] ?? 0)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`${METRIC_LABEL[metric]} per ${interval}, ${formatNumber(total)} in total. Use "View as table" for exact values.`}
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          >
            <defs>
              <clipPath id={clipId}><rect x={PAD.left} y={PAD.top} width={innerW} height={innerH + 2} /></clipPath>
            </defs>
            {ticks.map((t) => (
              <g key={t}>
                <line className={t === 0 ? 'axis-base' : 'grid'} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
                <text className="tick" x={PAD.left - 8} y={y(t)} textAnchor="end" dominantBaseline="middle">{formatNumber(t)}</text>
              </g>
            ))}
            {points.map((p, i) =>
              i % labelEvery === 0 ? (
                <text key={p.start} className="tick" x={x(i)} y={H - 8} textAnchor="middle">{formatBucket(p.local, interval)}</text>
              ) : null,
            )}
            <g clipPath={`url(#${clipId})`}>
              {prevValues.length > 1 && <path className="line-prev" d={linePath(prevValues, x, y)} />}
              <path className="area" d={area} />
              <path className="line" d={line} />
            </g>
            {hover !== null && hovered && (
              <g pointerEvents="none">
                <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={y(0)} />
                <circle className="marker" cx={x(hover)} cy={y(values[hover] ?? 0)} r={4.5} />
              </g>
            )}
          </svg>
          {hovered && hover !== null && (
            <div className="tooltip" style={{ left: `${(x(hover) / W) * 100}%` }} role="status">
              <strong>{formatBucket(hovered.local, interval)}</strong>
              <span>{METRIC_LABEL[metric]}: {formatNumber(values[hover] ?? 0)}</span>
              {prevValues.length > 0 && <span className="muted">Previous: {formatNumber(prevValues[hover] ?? 0)}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
