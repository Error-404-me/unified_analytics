import { Link, useLocation, useParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useApi } from '../lib/auth';
import { formatDateTime, formatDuration } from '../lib/format';
import { RangePicker, useRange } from '../components/RangePicker';
import { ErrorState, Loading, PageHeader } from '../components/States';

export function SessionsPage() {
  const { projectId = '' } = useParams();
  const { search } = useLocation();
  const api = useApi();
  const range = useRange();
  const w = range.window;

  const q = useInfiniteQuery({
    queryKey: ['analytics', projectId, 'sessions', w],
    queryFn: ({ pageParam }) => api.analytics.sessions(projectId, w, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.sessions) ?? [];

  return (
    <>
      <PageHeader title="Sessions" sub={<Link to={`/projects/${projectId}${search}`}>Back to project</Link>}>
        <RangePicker value={range.key} onChange={range.set} />
      </PageHeader>
      {q.isPending && <Loading />}
      {q.isError && <ErrorState error={q.error} onRetry={() => void q.refetch()} />}
      {q.data && rows.length === 0 && <p className="state">No sessions in this range.</p>}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Entry page</th>
                <th scope="col">Source</th>
                <th scope="col">Device</th>
                <th scope="col" className="num">Duration</th>
                <th scope="col" className="num">Events</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <th scope="row"><Link to={`/projects/${projectId}/sessions/${s.id}${search}`}>{formatDateTime(s.startedAt)}</Link></th>
                  <td className="cell-path" title={s.entryPath ?? ''}>{s.entryPath ?? '–'}</td>
                  <td>{s.utmSource ?? s.referrerDomain ?? 'Direct'}</td>
                  <td>{[s.deviceType, s.browser ?? s.os].filter(Boolean).join(' · ') || '–'}</td>
                  <td className="num">{formatDuration(s.durationSeconds)}</td>
                  <td className="num">{s.eventCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {q.hasNextPage && (
        <button type="button" className="button load-more" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
          {q.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}
    </>
  );
}
