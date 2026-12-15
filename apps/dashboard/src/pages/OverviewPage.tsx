import { Link, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../lib/auth';
import { formatNumber } from '../lib/format';
import { RangePicker, useRange } from '../components/RangePicker';
import { ErrorState, Loading, PageHeader } from '../components/States';

export function OverviewPage() {
  const api = useApi();
  const range = useRange();
  const { search } = useLocation();
  const overview = useQuery({
    queryKey: ['analytics', 'overview', range.window],
    queryFn: () => api.analytics.overview(range.window),
    refetchInterval: 30_000,
  });

  return (
    <>
      <PageHeader title="All projects" sub="Compare your websites and apps side by side.">
        <RangePicker value={range.key} onChange={range.set} />
      </PageHeader>
      {overview.isPending && <Loading />}
      {overview.isError && <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />}
      {overview.data && overview.data.length === 0 && (
        <div className="state">
          <p>You have no projects yet. A project is one website or app you want to measure.</p>
          <Link className="button button-primary" to="/projects/new">Create your first project</Link>
        </div>
      )}
      {overview.data && overview.data.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col" className="num">Active now</th>
                <th scope="col" className="num">Visitors</th>
                <th scope="col" className="num">Sessions</th>
                <th scope="col" className="num">Page views</th>
                <th scope="col" className="num">Events</th>
              </tr>
            </thead>
            <tbody>
              {overview.data.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    <Link to={`/projects/${p.id}${search}`}>{p.name}</Link>
                    <span className="muted small"> {p.platform.replace('_', ' ')}{p.status !== 'active' ? ` · ${p.status}` : ''}</span>
                  </th>
                  <td className="num">{formatNumber(p.activeVisitors)}</td>
                  <td className="num">{formatNumber(p.visitors)}</td>
                  <td className="num">{formatNumber(p.sessions)}</td>
                  <td className="num">{formatNumber(p.pageViews)}</td>
                  <td className="num">{formatNumber(p.events)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
