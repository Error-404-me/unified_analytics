import { beforeEach, describe, expect, it } from 'vitest';
import { RealtimeClient, type LiveMessage } from '../src/lib/realtime';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly OPEN = 1;
  readonly CONNECTING = 0;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close() { this.readyState = 3; this.onclose?.(); }
  // test helpers
  open() { this.readyState = 1; this.onopen?.(); }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function make() {
  const timers: Array<{ fn: () => void; ms: number; id: number; cleared: boolean }> = [];
  let tokens = 0;
  const client = new RealtimeClient({
    url: 'ws://api.test/realtime',
    getToken: async (fresh) => `token-${fresh ? 'fresh-' : ''}${++tokens}`,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    setTimer: (fn, ms) => { const t = { fn, ms, id: timers.length, cleared: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
    random: () => 0.5,
  });
  return { client, timers };
}

beforeEach(() => { FakeSocket.instances = []; });

describe('RealtimeClient', () => {
  it('authenticates with the first message (never in the URL), then subscribes', async () => {
    const { client } = make();
    client.subscribe('p1');
    client.start();
    const ws = FakeSocket.instances[0]!;
    expect(ws.url).toBe('ws://api.test/realtime');
    ws.open();
    await flush();
    expect(ws.sent).toEqual([{ type: 'auth', token: 'token-1' }]);
    ws.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 900_000).toISOString() });
    expect(client.status).toBe('live');
    expect(ws.sent[1]).toEqual({ type: 'subscribe', projectId: 'p1' });
  });

  it('sends subscribe immediately when already live, and unsubscribe', async () => {
    const { client } = make();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open(); await flush();
    ws.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 900_000).toISOString() });
    client.subscribe('p2');
    client.unsubscribe('p2');
    expect(ws.sent.slice(1)).toEqual([{ type: 'subscribe', projectId: 'p2' }, { type: 'unsubscribe', projectId: 'p2' }]);
  });

  it('forwards events and snapshots but swallows protocol acknowledgements', async () => {
    const { client } = make();
    const seen: LiveMessage[] = [];
    client.onMessage((m) => seen.push(m));
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open(); await flush();
    ws.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 900_000).toISOString() });
    ws.receive({ type: 'subscribed', projectId: 'p1' });
    ws.receive({ type: 'active', projectId: 'p1', windowSeconds: 300, activeVisitors: 2, pages: [] });
    ws.receive({ type: 'event', projectId: 'p1', event: { type: 'page_view', name: 'page_view', path: '/', occurredAt: 'x', visitorId: 'v', sessionId: 's' } });
    expect(seen.map((m) => m.type)).toEqual(['active', 'event']);
  });

  it('reconnects with backoff and resubscribes', async () => {
    const { client, timers } = make();
    client.subscribe('p1');
    client.start();
    FakeSocket.instances[0]!.open(); await flush();
    FakeSocket.instances[0]!.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 900_000).toISOString() });
    FakeSocket.instances[0]!.drop();
    expect(client.status).toBe('reconnecting');
    const retry = timers.filter((t) => !t.cleared).at(-1)!;
    expect(retry.ms).toBe(1000);
    retry.fn();
    const ws2 = FakeSocket.instances[1]!;
    ws2.open(); await flush();
    ws2.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 900_000).toISOString() });
    expect(ws2.sent.at(-1)).toEqual({ type: 'subscribe', projectId: 'p1' });
    expect(client.status).toBe('live');
  });

  it('backs off further on repeated failures', () => {
    const { client, timers } = make();
    client.start();
    FakeSocket.instances[0]!.drop();
    timers.filter((t) => !t.cleared).at(-1)!.fn();
    FakeSocket.instances[1]!.drop();
    expect(timers.filter((t) => !t.cleared).at(-1)!.ms).toBe(2000);
  });

  it('renews the token before it expires, on the same connection', async () => {
    const { client, timers } = make();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open(); await flush();
    ws.receive({ type: 'auth_ok', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });
    const renew = timers.filter((t) => !t.cleared).at(-1)!;
    expect(renew.ms).toBeGreaterThan(13 * 60_000);
    expect(renew.ms).toBeLessThan(14.1 * 60_000);
    renew.fn(); await flush();
    expect(ws.sent.at(-1)).toEqual({ type: 'auth', token: 'token-fresh-2' });
  });

  it('does not reconnect after stop()', async () => {
    const { client, timers } = make();
    client.start();
    client.stop();
    expect(client.status).toBe('closed');
    expect(timers.filter((t) => !t.cleared)).toHaveLength(0);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});
