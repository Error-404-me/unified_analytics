import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ActiveSnapshot } from '../lib/api';
import { formatNumber, formatRelative } from '../lib/format';
import { useLiveProject } from '../lib/live';

/** The one loud element: how many people are on the site right now. Always dark, in either theme. */
export function LivePanel({ projectId, initial }: { projectId: string; initial: ActiveSnapshot | undefined }) {
  const { active, feed, status } = useLiveProject(projectId);
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 10_000); // keeps "12s ago" labels honest
    return () => clearInterval(id);
  }, []);

  const snapshot = active ?? initial ?? null;
  const live = status === 'live';
  return (
    <section className="live-band" aria-label="Live activity">
      <div className="live-main">
        <p className="live-status">
          <span className={`dot ${live ? 'dot-on' : 'dot-off'}`} aria-hidden="true" />
          {live ? 'Live' : status === 'closed' ? 'Not connected' : 'Reconnecting…'}
        </p>
        <p className="live-number" aria-live="polite">{snapshot ? formatNumber(snapshot.activeVisitors) : '–'}</p>
        <p className="live-caption">
          {snapshot ? `${snapshot.activeVisitors === 1 ? 'person' : 'people'} active in the last ${Math.round(snapshot.windowSeconds / 60)} minutes` : 'Loading…'}
        </p>
        {snapshot && snapshot.pages.length > 0 && (
          <ul className="live-pages">
            {snapshot.pages.slice(0, 5).map((p) => (
              <li key={p.path}><span title={p.path}>{p.path}</span><b>{p.visitors}</b></li>
            ))}
          </ul>
        )}
      </div>
      <div className="live-feed">
        <h3>Latest events</h3>
        {feed.length === 0 ? (
          <p className="live-empty">{live ? 'Waiting for the next event…' : 'Live events appear here once connected.'}</p>
        ) : (
          <ul>
            {feed.slice(0, 8).map((e) => (
              <li key={e.key}>
                <span className="live-event-name">{e.type === 'page_view' ? 'Page view' : e.name}</span>
                <span className="live-event-path">{e.path ?? ''}</span>
                <time dateTime={e.occurredAt}>{formatRelative(e.occurredAt)}</time>
              </li>
            ))}
          </ul>
        )}
        <Link className="live-link" to={`/projects/${projectId}/sessions`}>Browse sessions</Link>
      </div>
    </section>
  );
}
