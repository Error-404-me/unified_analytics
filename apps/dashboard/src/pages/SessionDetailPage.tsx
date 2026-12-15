import { Link, useLocation, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../lib/auth';
import { formatDateTime, formatDuration } from '../lib/format';
import { ErrorState, Loading, PageHeader } from '../components/States';

export function SessionDetailPage() {
  const { projectId = '', sessionId = '' } = useParams();
  const { search } = useLocation();
  const api = useApi();
  const q = useQuery({ queryKey: ['session', projectId, sessionId], queryFn: () => api.analytics.session(projectId, sessionId) });

  if (q.isPending) return <Loading />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const { session, events, truncated } = q.data;
  const seconds = (Date.parse(session.lastActivityAt) - Date.parse(session.startedAt)) / 1000;

  return (
    <>
      <PageHeader
        title={`Session on ${formatDateTime(session.startedAt)}`}
        sub={<Link to={`/projects/${projectId}/sessions${search}`}>Back to sessions</Link>}
      />
      <dl className="facts">
        <div><dt>Duration</dt><dd>{formatDuration(seconds)}</dd></div>
        <div><dt>Page views</dt><dd>{session.pageViewCount}</dd></div>
        <div><dt>Events</dt><dd>{session.eventCount}</dd></div>
        <div><dt>Source</dt><dd>{session.utmSource ?? session.referrer ?? 'Direct'}</dd></div>
        {session.utmCampaign && <div><dt>Campaign</dt><dd>{session.utmCampaign}</dd></div>}
      </dl>
      <section className="section">
        <h2>What they did</h2>
        <ol className="timeline">
          {events.map((e) => (
            <li key={e.id}>
              <time dateTime={e.occurredAt}>{new Date(e.occurredAt).toLocaleTimeString()}</time>
              <span className="timeline-name">{e.type === 'page_view' ? 'Viewed' : e.name}</span>
              <span className="timeline-path">{e.path ?? ''}</span>
              {Object.keys(e.properties).length > 0 && <code className="timeline-props">{JSON.stringify(e.properties)}</code>}
            </li>
          ))}
        </ol>
        {truncated && <p className="muted">Only the first events of a long session are shown.</p>}
      </section>
    </>
  );
}
