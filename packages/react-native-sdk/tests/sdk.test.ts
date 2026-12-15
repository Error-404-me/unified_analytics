import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMobileClient, createNavigationTracker, randomId, type AppStateLike, type AsyncKV, type Deps } from '../src/sdk.js';

const KEY = `ua_abcdefgh_${'A'.repeat(43)}`;
const ENDPOINT = 'https://analytics.example.com';

class FakeDisk implements AsyncKV {
  data = new Map<string, string>();
  ops: string[] = [];
  getItem = async (k: string) => this.data.get(k) ?? null;
  setItem = async (k: string, v: string) => { this.ops.push(`set ${k}`); await Promise.resolve(); this.data.set(k, v); };
  removeItem = async (k: string) => { this.ops.push(`remove ${k}`); await Promise.resolve(); this.data.delete(k); };
  getAllKeys = async () => [...this.data.keys()];
}

class FakeAppState implements AppStateLike {
  currentState = 'active';
  handlers: Array<(s: string) => void> = [];
  removed = 0;
  addEventListener(_t: 'change', h: (s: string) => void) {
    this.handlers.push(h);
    return { remove: () => { this.removed++; this.handlers = this.handlers.filter((x) => x !== h); } };
  }
  emit(s: string) { for (const h of [...this.handlers]) h(s); this.currentState = s; }
}

interface Sent { url: string; headers: Record<string, string>; body: { anonymousId: string; context?: Record<string, string>; events: Array<Record<string, any>> } }

function setup(opts: { disk?: FakeDisk; appState?: FakeAppState; status?: number; platform?: Partial<Deps['platform']> } = {}) {
  const disk = opts.disk ?? new FakeDisk();
  const appState = opts.appState ?? new FakeAppState();
  const sent: Sent[] = [];
  const deps: Deps = {
    storage: disk,
    appState,
    platform: { os: 'android', version: 34, isTablet: false, language: 'en-US', ...opts.platform },
    fetch: async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { status: opts.status ?? 202, headers: { get: () => null }, json: async () => ({ accepted: 1, duplicates: 0, rejected: [] }) };
    },
  };
  return { disk, appState, sent, deps };
}

describe('mobile client', () => {
  it('sends screen views and custom events with device context and the key header', async () => {
    const t = setup({ platform: { os: 'ios', version: '17.4', isTablet: true, language: 'fil-PH' } });
    const c = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, appVersion: '2.3.1', trackLifecycle: false }, t.deps);
    c.screen('Home');
    c.track('add_to_cart', { sku: 'A1' });
    await c.flush();
    assert.equal(t.sent.length, 1);
    const s = t.sent[0]!;
    assert.equal(s.url, `${ENDPOINT}/v1/collect`);
    assert.equal(s.headers['x-api-key'], KEY);
    assert.deepEqual(s.body.context, { os: 'iOS', osVersion: '17.4', deviceType: 'tablet', appVersion: '2.3.1', language: 'fil-PH' });
    assert.deepEqual(s.body.events.map((e) => [e.type, e.name, e.path]), [['screen_view', 'screen_view', 'Home'], ['custom', 'add_to_cart', undefined]]);
    assert.match(s.body.anonymousId, /^[A-Za-z0-9_-]{8,64}$/);
    c.destroy();
  });

  it('keeps the same anonymous id across app launches, and sends events left from the last launch', async () => {
    const disk = new FakeDisk();
    const first = setup({ disk, status: 503 }); // server down: events stay queued
    const c1 = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, trackLifecycle: false }, first.deps);
    c1.screen('Home');
    await c1.flush();
    await c1.settled();
    const id = first.sent[0]!.body.anonymousId;
    const eventId = first.sent[0]!.body.events[0]!.eventId;
    c1.destroy();

    const second = setup({ disk });
    const c2 = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, trackLifecycle: false }, second.deps);
    assert.equal(c2.pending(), 1, 'the unsent event was adopted from storage');
    await c2.flush();
    assert.equal(second.sent[0]!.body.anonymousId, id);
    assert.equal(second.sent[0]!.body.events[0]!.eventId, eventId, 'same id, so the server deduplicates a double send');
    c2.destroy();
  });

  it('writes to storage in order (a set is never overtaken by a later remove)', async () => {
    const t = setup();
    const c = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, trackLifecycle: false }, t.deps);
    c.screen('A');
    await c.flush();
    c.reset();
    await c.settled();
    const lastQueueOps = t.disk.ops.filter((o) => o.includes(':q:'));
    assert.ok(lastQueueOps.at(-1)?.startsWith('remove'), `ops were: ${lastQueueOps.join(', ')}`);
    assert.equal([...t.disk.data.keys()].some((k) => k.endsWith(':aid')), false);
    c.destroy();
  });

  it('records lifecycle events and flushes when the app goes to the background', async () => {
    const t = setup();
    const c = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT }, t.deps);
    t.appState.emit('background');
    await c.flush();
    t.appState.emit('active');
    t.appState.emit('active'); // duplicate notifications are ignored
    await c.flush();
    const names = t.sent.flatMap((s) => s.body.events.map((e) => `${e.type}:${e.name}`));
    assert.deepEqual(names, ['app_lifecycle:app_opened', 'app_lifecycle:app_backgrounded', 'app_lifecycle:app_foregrounded']);
    c.destroy();
    assert.equal(t.appState.removed, 1);
  });

  it('collects nothing until consent is granted when requireConsent is on', async () => {
    const t = setup();
    const c = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, requireConsent: true, trackLifecycle: false }, t.deps);
    c.screen('Home');
    await c.flush();
    assert.equal(t.sent.length, 0);
    assert.equal(c.pending(), 0);
    c.grantConsent();
    c.screen('Home');
    await c.flush();
    assert.equal(t.sent.length, 1);
    c.revokeConsent();
    assert.equal(c.isEnabled(), false);
    c.destroy();
  });

  it('works when storage is broken', async () => {
    const t = setup();
    t.disk.getAllKeys = async () => { throw new Error('disk unavailable'); };
    t.disk.setItem = async () => { throw new Error('disk full'); };
    const c = await createMobileClient({ apiKey: KEY, endpoint: ENDPOINT, trackLifecycle: false }, t.deps);
    c.track('x');
    await c.flush();
    await c.settled();
    assert.equal(t.sent.length, 1);
    c.destroy();
  });

  it('rejects a malformed key up front', async () => {
    const t = setup();
    await assert.rejects(createMobileClient({ apiKey: 'nope', endpoint: ENDPOINT }, t.deps), /tracking key/);
  });
});

describe('navigation tracker', () => {
  it('reports only real screen changes', () => {
    let route: string | undefined = 'Home';
    const seen: string[] = [];
    const tracker = createNavigationTracker({ getCurrentRoute: () => (route ? { name: route } : undefined) }, (n) => seen.push(n));
    tracker.onReady();
    tracker.onStateChange();
    route = 'Profile';
    tracker.onStateChange();
    route = undefined;
    tracker.onStateChange();
    route = 'Profile';
    tracker.onStateChange();
    assert.deepEqual(seen, ['Home', 'Profile']);
  });
});

describe('randomId', () => {
  it('matches the server pattern and is unique', () => {
    const ids = new Set(Array.from({ length: 200 }, randomId));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  });
});
