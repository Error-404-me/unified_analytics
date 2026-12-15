import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const KEY = `ua_abcdefgh_${'B'.repeat(43)}`;

type Listener = (e?: unknown) => void;
class FakeTarget {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener) {
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string, event?: unknown) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  count(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

const g = globalThis as Record<string, unknown>;
const saved: Record<string, PropertyDescriptor | undefined> = {};
const names = ['window', 'document', 'history', 'location', 'navigator', 'fetch'];

let win: FakeTarget & { localStorage: Storage };
let doc: FakeTarget & { visibilityState: string; referrer: string; title: string };
let loc: { pathname: string; search: string };
let hist: { pushState: (...a: unknown[]) => void; replaceState: (...a: unknown[]) => void };
let requests: Array<{ url: string; body: any; keepalive: boolean }>;

function install(opts: { referrer?: string; path?: string; search?: string; dnt?: boolean } = {}) {
  const store = new Map<string, string>();
  win = Object.assign(new FakeTarget(), {
    localStorage: {
      get length() { return store.size; },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    } as unknown as Storage,
  });
  doc = Object.assign(new FakeTarget(), { visibilityState: 'visible', referrer: opts.referrer ?? '', title: 'Secret Title for Alice' });
  loc = { pathname: opts.path ?? '/', search: opts.search ?? '' };
  hist = {
    pushState: (_s: unknown, _t: unknown, url: unknown) => void (loc.pathname = String(url).split('?')[0]!),
    replaceState: (_s: unknown, _t: unknown, url: unknown) => void (loc.pathname = String(url).split('?')[0]!),
  };
  requests = [];
  const values: Record<string, unknown> = {
    window: win,
    document: doc,
    history: hist,
    location: loc,
    navigator: { language: 'fil-PH', doNotTrack: opts.dnt ? '1' : null },
    fetch: async (url: string, init: { body: string; keepalive: boolean }) => {
      requests.push({ url, body: JSON.parse(init.body), keepalive: init.keepalive });
      return { status: 202, headers: { get: () => null }, json: async () => ({}) };
    },
  };
  for (const n of names) {
    saved[n] = Object.getOwnPropertyDescriptor(globalThis, n);
    Object.defineProperty(globalThis, n, { value: values[n], configurable: true, writable: true });
  }
}
function uninstall() {
  for (const n of names) {
    if (saved[n]) Object.defineProperty(globalThis, n, saved[n]!);
    else delete g[n];
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('browser client', () => {
  let create: typeof import('../src/browser.js').createBrowserClient;
  beforeEach(async () => {
    ({ createBrowserClient: create } = await import('../src/browser.js'));
  });
  afterEach(uninstall);

  it('sends a page view on load with referrer, UTM and language, but not the title or query string', async () => {
    install({ referrer: 'https://news.example/story?id=1', path: '/landing', search: '?utm_source=nl&utm_medium=email&utm_campaign=dec&token=abc' });
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000' });
    await client.flush();
    assert.equal(requests.length, 1);
    const [event] = requests[0]!.body.events;
    assert.equal(event.type, 'page_view');
    assert.equal(event.path, '/landing');
    assert.equal(event.referrer, 'https://news.example/story?id=1');
    assert.deepEqual(event.utm, { source: 'nl', medium: 'email', campaign: 'dec' });
    assert.equal(event.properties, undefined, 'page titles are off by default');
    assert.ok(!JSON.stringify(requests[0]!.body).includes('token=abc'));
    assert.equal(requests[0]!.body.context.language, 'fil-PH');
    client.destroy();
  });

  it('includes the title only when asked to', async () => {
    install();
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000', capturePageTitle: true });
    await client.flush();
    assert.equal(requests[0]!.body.events[0].properties.title, 'Secret Title for Alice');
    client.destroy();
  });

  it('tracks single-page-app navigation, ignores same-path updates, and sends no referrer for them', async () => {
    install({ referrer: 'https://google.example/' });
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000' });
    hist.pushState({}, '', '/products');
    await tick();
    hist.replaceState({}, '', '/products'); // same path: no new view
    await tick();
    hist.pushState({}, '', '/cart');
    await tick();
    loc.pathname = '/products';
    win.emit('popstate'); // back button
    await tick();
    await client.flush();
    const events = requests.flatMap((r) => r.body.events);
    assert.deepEqual(events.map((e: any) => e.path), ['/', '/products', '/cart', '/products']);
    assert.equal(events[0].referrer, 'https://google.example/');
    assert.ok(events.slice(1).every((e: any) => e.referrer === undefined));
    client.destroy();
  });

  it('flushes with keepalive when the page is hidden or unloaded', async () => {
    install();
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000' });
    client.track('bye');
    doc.visibilityState = 'hidden';
    doc.emit('visibilitychange');
    await client.flush();
    assert.ok(requests.length >= 1);
    assert.ok(requests.every((r) => r.keepalive));
    assert.deepEqual(requests.flatMap((r) => r.body.events.map((e: any) => e.name)).sort(), ['bye', 'page_view']);
    client.destroy();
  });

  it('records only data-ua-event clicks, with data-ua-prop-* properties and no element text', async () => {
    install();
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000', autoPageViews: false, autoClicks: true });
    class FakeElement { closest() { return this.tracked; } constructor(public tracked: any) {} }
    (g as any).Element = FakeElement;
    const button = { dataset: { uaEvent: 'signup_clicked', uaPropPlan: 'pro', uaPropAbTest: 'b', other: 'ignored' }, textContent: 'Alice Smith' };
    doc.emit('click', { target: new FakeElement(button) });
    doc.emit('click', { target: new FakeElement(null) }); // not tracked
    await client.flush();
    const events = requests.flatMap((r) => r.body.events);
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'signup_clicked');
    assert.deepEqual(events[0].properties, { path: '/', plan: 'pro', abTest: 'b' });
    assert.ok(!JSON.stringify(events).includes('Alice'));
    delete g.Element;
    client.destroy();
  });

  it('does nothing under Do Not Track', async () => {
    install({ dnt: true });
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000' });
    client.track('x');
    await client.flush();
    assert.equal(requests.length, 0);
    assert.equal(win.localStorage.length, 0, 'not even an anonymous id is stored');
    client.destroy();
  });

  it('destroy() restores history and removes every listener', () => {
    install();
    const originalPush = hist.pushState;
    const client = create({ apiKey: KEY, endpoint: 'http://localhost:3000' });
    assert.notEqual(hist.pushState, originalPush);
    client.destroy();
    assert.equal(hist.pushState, originalPush);
    assert.equal(win.count('pagehide') + win.count('online') + win.count('popstate') + doc.count('visibilitychange'), 0);
  });
});
