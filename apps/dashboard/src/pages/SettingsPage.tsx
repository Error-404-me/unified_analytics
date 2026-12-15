import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Platform, Project } from '../lib/api';
import { API_URL } from '../lib/api';
import { useApi } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { CopyButton, ErrorState, Loading, PageHeader, errorMessage } from '../components/States';

const parseOrigins = (text: string): string[] =>
  text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

export function installSnippet(secret: string, endpoint: string): string {
  return `<script defer src="/ua.min.js"\n        data-api-key="${secret}"\n        data-endpoint="${endpoint}"></script>`;
}

// ------------------------------------------------------------------ new project

export function NewProjectPage() {
  const api = useApi();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState<Platform>('website');
  const [origins, setOrigins] = useState('');
  const create = useMutation({
    mutationFn: () => api.projects.create({ name: name.trim(), platform, allowedOrigins: platform === 'website' ? parseOrigins(origins) : [] }),
    onSuccess: (project) => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/projects/${project.id}/settings`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <>
      <PageHeader title="New project" sub="One project per website or app." />
      <form className="form" onSubmit={submit}>
        <label>
          Name
          <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Type
          <select value={platform} onChange={(e) => setPlatform(e.target.value as Platform)}>
            <option value="website">Website</option>
            <option value="android">Android app</option>
            <option value="ios">iOS app</option>
            <option value="react_native">React Native app</option>
          </select>
        </label>
        {platform === 'website' && (
          <label>
            Allowed website addresses
            <textarea rows={3} placeholder="https://www.example.com" value={origins} onChange={(e) => setOrigins(e.target.value)} />
            <span className="muted small">One per line. Only pages on these addresses can send data. Example: http://localhost:5174</span>
          </label>
        )}
        {create.isError && <p className="form-error" role="alert">{errorMessage(create.error)}</p>}
        <button className="button button-primary" type="submit" disabled={create.isPending || !name.trim()}>
          {create.isPending ? 'Creating…' : 'Create project'}
        </button>
      </form>
    </>
  );
}

// -------------------------------------------------------------------- settings

export function SettingsPage() {
  const { projectId = '' } = useParams();
  const api = useApi();
  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => api.projects.get(projectId) });
  if (project.isPending) return <Loading />;
  if (project.isError) return <ErrorState error={project.error} onRetry={() => void project.refetch()} />;
  return (
    <>
      <PageHeader title={`${project.data.name} settings`} sub={<Link to={`/projects/${projectId}`}>Back to project</Link>} />
      <DetailsForm project={project.data} />
      <KeysSection project={project.data} />
      <DangerZone project={project.data} />
    </>
  );
}

function DetailsForm({ project }: { project: Project }) {
  const api = useApi();
  const qc = useQueryClient();
  const [name, setName] = useState(project.name);
  const [origins, setOrigins] = useState(project.allowedOrigins.join('\n'));
  const [timeout, setTimeoutMinutes] = useState(String(project.sessionTimeoutMinutes));
  const [paused, setPaused] = useState(project.status === 'paused');
  useEffect(() => {
    setName(project.name);
    setOrigins(project.allowedOrigins.join('\n'));
    setTimeoutMinutes(String(project.sessionTimeoutMinutes));
    setPaused(project.status === 'paused');
  }, [project]);

  const save = useMutation({
    mutationFn: () =>
      api.projects.update(project.id, {
        name: name.trim(),
        allowedOrigins: parseOrigins(origins),
        sessionTimeoutMinutes: Number(timeout),
        ...(project.status === 'archived' ? {} : { status: paused ? ('paused' as const) : ('active' as const) }),
      }),
    onSuccess: (updated) => {
      qc.setQueryData(['project', project.id], updated);
      void qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <form className="form section" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <h2>Details</h2>
      <label>Name<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
      {project.platform === 'website' && (
        <label>
          Allowed website addresses
          <textarea rows={3} value={origins} onChange={(e) => setOrigins(e.target.value)} />
          <span className="muted small">One per line. Browsers on other addresses are rejected.</span>
        </label>
      )}
      <label>
        Session timeout (minutes)
        <input type="number" min={1} max={240} value={timeout} onChange={(e) => setTimeoutMinutes(e.target.value)} />
        <span className="muted small">A visit ends after this much inactivity.</span>
      </label>
      {project.status !== 'archived' && (
        <label className="check">
          <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
          Pause collection (new events are rejected)
        </label>
      )}
      {save.isError && <p className="form-error" role="alert">{errorMessage(save.error)}</p>}
      {save.isSuccess && <p className="form-ok" role="status">Saved.</p>}
      <button className="button button-primary" type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save changes'}</button>
    </form>
  );
}

function KeysSection({ project }: { project: Project }) {
  const api = useApi();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<{ name: string; secret: string } | null>(null);
  const keys = useQuery({ queryKey: ['keys', project.id], queryFn: () => api.keys.list(project.id) });
  const create = useMutation({
    mutationFn: () => api.keys.create(project.id, name.trim()),
    onSuccess: (r) => {
      setFresh({ name: r.key.name, secret: r.secret });
      setName('');
      void qc.invalidateQueries({ queryKey: ['keys', project.id] });
    },
  });
  const revoke = useMutation({
    mutationFn: (keyId: string) => api.keys.revoke(project.id, keyId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['keys', project.id] }),
  });

  return (
    <section className="section">
      <h2>Tracking keys</h2>
      <p className="muted">A tracking key lets one site or app send events to this project, and nothing else.</p>

      {fresh && (
        <div className="secret" role="status">
          <p><strong>Copy “{fresh.name}” now.</strong> It is shown only once; afterwards only its first characters are kept.</p>
          <code className="secret-value">{fresh.secret}</code>
          <div className="row">
            <CopyButton text={fresh.secret} label="Copy key" />
            <button type="button" className="button button-small" onClick={() => setFresh(null)}>I have saved it</button>
          </div>
          {project.platform === 'website' && (
            <>
              <p className="small">Add this to your website:</p>
              <pre className="snippet">{installSnippet(fresh.secret, API_URL)}</pre>
              <CopyButton text={installSnippet(fresh.secret, API_URL)} label="Copy snippet" />
            </>
          )}
        </div>
      )}

      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <label>
          Key name
          <input required maxLength={80} placeholder="Production site" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <button className="button" type="submit" disabled={create.isPending || !name.trim()}>Create key</button>
      </form>
      {create.isError && <p className="form-error" role="alert">{errorMessage(create.error)}</p>}

      {keys.isPending && <Loading />}
      {keys.isError && <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />}
      {keys.data && keys.data.length === 0 && <p className="muted">No keys yet.</p>}
      {keys.data && keys.data.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th scope="col">Name</th><th scope="col">Key starts with</th><th scope="col">Last used</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {keys.data.map((k) => (
                <tr key={k.id}>
                  <th scope="row">{k.name}</th>
                  <td><code>{k.prefix}…</code></td>
                  <td>{k.lastUsedAt ? formatDateTime(k.lastUsedAt) : 'Never'}</td>
                  <td>{k.status}</td>
                  <td className="num">
                    {k.status === 'active' && (
                      <button
                        type="button"
                        className="link-button danger"
                        disabled={revoke.isPending}
                        onClick={() => { if (window.confirm(`Revoke “${k.name}”? Anything using it stops sending data.`)) revoke.mutate(k.id); }}
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function DangerZone({ project }: { project: Project }) {
  const api = useApi();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState('');
  const archive = useMutation({
    mutationFn: () => api.projects.archive(project.id),
    onSuccess: (p) => { qc.setQueryData(['project', project.id], p); void qc.invalidateQueries({ queryKey: ['projects'] }); },
  });
  const remove = useMutation({
    mutationFn: () => api.projects.remove(project.id, confirm),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['projects'] }); navigate('/'); },
  });
  return (
    <section className="section danger-zone">
      <h2>Archive or delete</h2>
      {project.status !== 'archived' && (
        <p>
          <button type="button" className="button" disabled={archive.isPending} onClick={() => archive.mutate()}>Archive project</button>
          <span className="muted small"> Stops collection and keeps the data.</span>
        </p>
      )}
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); remove.mutate(); }}>
        <label>
          To delete everything permanently, type <code>{project.slug}</code>
          <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
        </label>
        <button className="button button-danger" type="submit" disabled={confirm !== project.slug || remove.isPending}>Delete forever</button>
      </form>
      {remove.isError && <p className="form-error" role="alert">{errorMessage(remove.error)}</p>}
    </section>
  );
}
