import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_URL, type ActiveSnapshot } from './api';
import { useApi, useAuth } from './auth';
import { RealtimeClient, type LiveEvent, type LiveStatus } from './realtime';

const MAX_FEED = 30;

interface LiveContextValue {
  status: LiveStatus;
  client: RealtimeClient | null;
  active: Record<string, ActiveSnapshot>;
  feed: Record<string, Array<LiveEvent & { key: number }>>;
}

const LiveContext = createContext<LiveContextValue>({ status: 'closed', client: null, active: {}, feed: {} });

export const toWebSocketUrl = (apiUrl: string): string => apiUrl.replace(/\/$/, '').replace(/^http/, 'ws') + '/realtime';

/** One WebSocket for the whole app while signed in. Pages subscribe to the projects they show. */
export function LiveProvider({ children, url = toWebSocketUrl(API_URL) }: { children: ReactNode; url?: string }) {
  const api = useApi();
  const { status: authStatus } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('closed');
  const [active, setActive] = useState<LiveContextValue['active']>({});
  const [feed, setFeed] = useState<LiveContextValue['feed']>({});
  const [client, setClient] = useState<RealtimeClient | null>(null);
  const counter = useRef(0);
  const lastInvalidate = useRef(0);

  useEffect(() => {
    if (authStatus !== 'signedIn') return;
    const rt = new RealtimeClient({ url, getToken: (fresh) => api.getToken(fresh) });
    const offStatus = rt.onStatus((next) => {
      setStatus(next);
      // Messages may have been missed while disconnected, so reload totals when the link returns.
      if (next === 'live') void queryClient.invalidateQueries({ queryKey: ['analytics'] });
    });
    const offMessage = rt.onMessage((message) => {
      if (message.type === 'active') {
        const { type: _t, projectId, ...snapshot } = message;
        setActive((prev) => ({ ...prev, [projectId]: snapshot }));
      } else if (message.type === 'event') {
        const key = ++counter.current;
        setFeed((prev) => ({
          ...prev,
          [message.projectId]: [{ ...message.event, key }, ...(prev[message.projectId] ?? [])].slice(0, MAX_FEED),
        }));
        // Refresh the charts at most every 15 s while events keep arriving.
        const now = Date.now();
        if (now - lastInvalidate.current > 15_000) {
          lastInvalidate.current = now;
          void queryClient.invalidateQueries({ queryKey: ['analytics'] });
        }
      }
    });
    setClient(rt);
    rt.start();
    return () => {
      offStatus();
      offMessage();
      rt.stop();
      setClient(null);
      setStatus('closed');
      setActive({});
      setFeed({});
    };
  }, [authStatus, api, url, queryClient]);

  const value = useMemo(() => ({ status, client, active, feed }), [status, client, active, feed]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export const useLiveStatus = (): LiveStatus => useContext(LiveContext).status;

/** Subscribes to a project while the calling component is mounted. */
export function useLiveProject(projectId: string | undefined): { active: ActiveSnapshot | null; feed: LiveContextValue['feed'][string]; status: LiveStatus } {
  const { client, active, feed, status } = useContext(LiveContext);
  useEffect(() => {
    if (!client || !projectId) return;
    client.subscribe(projectId);
    return () => client.unsubscribe(projectId);
  }, [client, projectId]);
  return { active: projectId ? (active[projectId] ?? null) : null, feed: projectId ? (feed[projectId] ?? []) : [], status };
}
