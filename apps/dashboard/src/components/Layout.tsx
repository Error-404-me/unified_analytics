import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApi, useAuth } from '../lib/auth';
import { useLiveStatus } from '../lib/live';

type Theme = 'system' | 'light' | 'dark';

function readTheme(): Theme {
  try {
    const saved = localStorage.getItem('ua-theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    try {
      if (theme === 'system') localStorage.removeItem('ua-theme');
      else localStorage.setItem('ua-theme', theme);
    } catch {
      /* private mode: the choice just lasts for this visit */
    }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === 'system' ? 'dark' : t === 'dark' ? 'light' : 'system'))];
}

export function Layout() {
  const api = useApi();
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const liveStatus = useLiveStatus();
  const [theme, cycleTheme] = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => setMenuOpen(false), [location.pathname]);

  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects.list('all') });
  const search = location.search;

  return (
    <div className="shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="topbar">
        <button type="button" className="icon-button menu-toggle" aria-expanded={menuOpen} aria-controls="sidebar" onClick={() => setMenuOpen((v) => !v)}>
          Menu
        </button>
        <strong className="brand">Analytics</strong>
      </header>

      <aside id="sidebar" className={`sidebar${menuOpen ? ' open' : ''}`}>
        <div className="sidebar-brand">
          <strong className="brand">Analytics</strong>
          <span className={`dot ${liveStatus === 'live' ? 'dot-on' : 'dot-off'}`} title={liveStatus === 'live' ? 'Live updates connected' : 'Live updates not connected'} role="img" aria-label={liveStatus === 'live' ? 'Live updates connected' : 'Live updates not connected'} />
        </div>
        <nav aria-label="Main">
          <NavLink to={`/${search}`} end>All projects</NavLink>
          <p className="nav-heading">Projects</p>
          {projects.isPending && <p className="muted small nav-note">Loading…</p>}
          {projects.isError && <p className="muted small nav-note">Could not load projects.</p>}
          {projects.data?.length === 0 && <p className="muted small nav-note">No projects yet.</p>}
          {projects.data?.map((p) => (
            <NavLink key={p.id} to={`/projects/${p.id}${search}`} className={p.status === 'archived' ? 'is-archived' : undefined}>
              {p.name}
              {p.status !== 'active' && <span className="badge">{p.status}</span>}
            </NavLink>
          ))}
          <NavLink to="/projects/new">New project</NavLink>
        </nav>
        <div className="sidebar-foot">
          <p className="small muted" title={user?.email}>{user?.displayName ?? user?.email}</p>
          <div className="row">
            <button type="button" className="link-button" onClick={cycleTheme}>Theme: {theme}</button>
            <button
              type="button"
              className="link-button"
              onClick={async () => {
                await api.logout();
                navigate('/login', { replace: true });
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </aside>

      <main id="main" className="main">
        <Outlet />
      </main>
    </div>
  );
}
