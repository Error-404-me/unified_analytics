import type { Summary } from '../lib/api';
import { formatChange, formatDuration, formatNumber, formatPercent, percentChange } from '../lib/format';
import { METRIC_LABEL, type Metric } from './TimeseriesChart';

const SELECTABLE: Metric[] = ['visitors', 'sessions', 'pageViews', 'events'];

function Delta({ change, lowerIsBetter = false }: { change: number | null; lowerIsBetter?: boolean }) {
  const tone = change === null || change === 0 ? 'flat' : (change > 0) !== lowerIsBetter ? 'good' : 'bad';
  return <span className={`delta delta-${tone}`}>{formatChange(change)}</span>;
}

/** The headline numbers. The first four also choose which metric the chart below plots. */
export function KpiStrip({ summary, metric, onMetric }: { summary: Summary; metric: Metric; onMetric: (m: Metric) => void }) {
  const { current, previous } = summary;
  return (
    <div className="kpis" role="group" aria-label="Key numbers">
      {SELECTABLE.map((m) => (
        <button key={m} type="button" className="kpi kpi-select" aria-pressed={metric === m} onClick={() => onMetric(m)}>
          <span className="kpi-label">{METRIC_LABEL[m]}</span>
          <span className="kpi-value">{formatNumber(current[m])}</span>
          <Delta change={percentChange(current[m], previous[m])} />
        </button>
      ))}
      <div className="kpi">
        <span className="kpi-label">Avg. session</span>
        <span className="kpi-value">{formatDuration(current.avgSessionSeconds)}</span>
        <Delta change={percentChange(current.avgSessionSeconds, previous.avgSessionSeconds)} />
      </div>
      <div className="kpi">
        <span className="kpi-label">Bounce rate</span>
        <span className="kpi-value">{formatPercent(current.bounceRate)}</span>
        <Delta
          lowerIsBetter
          change={current.bounceRate === null || previous.bounceRate === null ? null : percentChange(current.bounceRate, previous.bounceRate)}
        />
      </div>
    </div>
  );
}
