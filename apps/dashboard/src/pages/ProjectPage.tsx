import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../lib/auth';
import { intervalFor } from '../lib/range';
import { RangePicker, useRange } from '../components/RangePicker';
import { KpiStrip } from '../components/KpiStrip';
import { TimeseriesChart, type Metric } from '../components/TimeseriesChart';
import { BarList } from '../components/BarList';
import { LivePanel } from '../components/LivePanel';
import { ErrorState, Loading, PageHeader } from '../components/States';

export function ProjectPage() {
  const { projectId = '' } = useParams();
  const api = useApi();
  const range = useRange();
  const { search } = useLocation();
  const [metric, setMetric] = useState<Metric>('visitors');
  const w = range.window;
  const interval = intervalFor(range.key);

  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => api.projects.get(projectId) });
  const summary = useQuery({ queryKey: ['analytics', projectId, 'summary', w], queryFn: () => api.analytics.summary(projectId, w) });
  const series = useQuery({ queryKey: ['analytics', projectId, 'timeseries', w, interval], queryFn: () => api.analytics.timeseries(projectId, w, interval) });
  const previousWindow = summary.data ? { ...summary.data.previousRange, tz: w.tz } : null;
  const previous = useQuery({
    queryKey: ['analytics', projectId, 'timeseries-prev', previousWindow, interval],
    queryFn: () => api.analytics.timeseries(projectId, previousWindow!, interval),
    enabled: previousWindow !== null,
  });
  const pages = useQuery({ queryKey: ['analytics', projectId, 'pages', w], queryFn: () => api.analytics.pages(projectId, w) });
  const sources = useQuery({ queryKey: ['analytics', projectId, 'acq', w], queryFn: () => api.analytics.acquisition(projectId, w, 'referrer') });
  const devices = useQuery({ queryKey: ['analytics', projectId, 'aud', w], queryFn: () => api.analytics.audience(projectId, w, 'device_type') });
  const countries = useQuery({ queryKey: ['analytics', projectId, 'country', w], queryFn: () => api.analytics.audience(projectId, w, 'country') });
  const events = useQuery({ queryKey: ['analytics', projectId, 'events', w], queryFn: () => api.analytics.events(projectId, w) });
  const active = useQuery({ queryKey: ['analytics', projectId, 'active'], queryFn: () => api.analytics.active(projectId) });

  if (project.isPending) return <Loading />;
  if (project.isError) return <ErrorState error={project.error} onRetry={() => void project.refetch()} />;

  const toItems = (rows: Array<{ value: string | null; visitors: number; sessions?: number }> | undefined, fallback: string) =>
    (rows ?? []).map((r) => ({ key: r.value ?? fallback, label: r.value ?? fallback, value: r.sessions ?? r.visitors }));

  return (
    <>
      <PageHeader title={project.data.name} sub={`${project.data.platform.replace('_', ' ')} · ${project.data.status}`}>
        <RangePicker value={range.key} onChange={range.set} />
        <Link className="button" to={`/projects/${projectId}/sessions${search}`}>Sessions</Link>
        <Link className="button" to={`/projects/${projectId}/settings`}>Settings</Link>
      </PageHeader>

      <LivePanel projectId={projectId} initial={active.data} />

      <section className="section" aria-label="Overview">
        {summary.isPending && <Loading />}
        {summary.isError && <ErrorState error={summary.error} onRetry={() => void summary.refetch()} />}
        {summary.data && <KpiStrip summary={summary.data} metric={metric} onMetric={setMetric} />}
        {series.isError && <ErrorState error={series.error} onRetry={() => void series.refetch()} />}
        {series.data && (
          <TimeseriesChart points={series.data.points} previous={previous.data?.points} metric={metric} interval={interval} />
        )}
      </section>

      <div className="grid-2">
        <BarList
          title="Top pages"
          valueLabel="Views"
          empty="No page views in this range."
          items={(pages.data ?? []).map((p) => ({ key: p.path, label: p.path, value: p.views, detail: `${p.visitors} visitors` }))}
        />
        <BarList title="Where visitors come from" valueLabel="Sessions" empty="No referrer data yet." items={toItems(sources.data, 'Direct or unknown')} />
        <BarList title="Devices" valueLabel="Sessions" empty="No device data yet." items={toItems(devices.data, 'Unknown')} />
        <BarList title="Countries" valueLabel="Sessions" empty="No country data. Countries need a proxy header; see the guide." items={toItems(countries.data, 'Unknown')} />
        <BarList
          title="Events"
          valueLabel="Count"
          empty="No events in this range."
          items={(events.data ?? []).map((e) => ({ key: `${e.type}:${e.name}`, label: e.name, value: e.count, detail: `${e.visitors} visitors` }))}
        />
      </div>
    </>
  );
}
