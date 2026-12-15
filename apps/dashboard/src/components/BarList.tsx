import type { ReactNode } from 'react';
import { formatNumber } from '../lib/format';

export interface BarItem {
  key: string;
  label: string;
  value: number;
  detail?: string;
}

/** A ranked list where the bar length is the value. Text stays in text ink; only the bar is colored. */
export function BarList({ title, items, empty, valueLabel }: { title: ReactNode; items: BarItem[]; empty: string; valueLabel: string }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <section className="panel" aria-label={typeof title === 'string' ? title : undefined}>
      <header className="panel-head">
        <h3>{title}</h3>
        <span className="muted small">{valueLabel}</span>
      </header>
      {items.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ol className="barlist">
          {items.map((item) => (
            <li key={item.key}>
              <div className="barlist-row">
                <span className="barlist-label" title={item.label}>{item.label}</span>
                <span className="barlist-value">{formatNumber(item.value)}</span>
              </div>
              <div className="barlist-track" aria-hidden="true">
                <div className="barlist-bar" style={{ width: `${Math.max(2, (item.value / max) * 100)}%` }} />
              </div>
              {item.detail && <span className="muted small">{item.detail}</span>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
