import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient, type Env, type FetchInit, type FetchResponse, type KV, type Options } from '../src/client.js';

const KEY = `ua_abcdefgh_${'A'.repeat(43)}`;
const ENDPOINT = 'https://analytics.example.com';
const ID = /^[A-Za-z0-9_-]{8,64}$/;

let ids = 0; // shared, like real random ids: two page loads never get the same one

class MemoryStorage implements KV {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
  keys = () => [...this.data.keys()];
}

interface Call { url: string; init: FetchInit; body: { anonymousId: string; context?: { language: string }; events: Array<Record<string, any>> } }

function setup(options: Partial<Options> = {}, overrides: Partial<Env> = {}, storage = new MemoryStorage()) {
  const calls: Call[] = [];
  const responses: Array<FetchResponse | Error> = [];
  const timers: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextTimer = 1;
  let clock = Date.parse('2026-12-14T12:00:00.000Z');
  const reply = (status: number, body: unknown = { accepted: 1, duplicates: 0, rejected: [] }, headers: Record<string, string> = {}): FetchResponse => ({
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    json: async () => body,
  });
  const env: Env = {
    fetch: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      const next = responses.shift() ?? reply(202);
      if (next instanceof Error) throw next;
      return next;
    },
    now: () => clock,
    random: () => 0.5, // jitter factor becomes exactly 1
    randomId: () => `id-${String(++ids).padStart(8, '0')}`,
    storage,
    setTimer: (fn, ms) => {
      const t = { id: nextTimer++, fn, ms };
      timers.push(t);
      return t.id;
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
    language: () => 'en-US',
    ...overrides,
  };
  const client = createClient({ apiKey: KEY, endpoint: ENDPOINT, ...options }, env);
  return {
    client, env, calls, responses, timers, storage, reply,
    advance: (ms: number) => void (clock += ms),
    /** Fire the earliest pending timer and wait for the flush it starts. */
    async fire() {
      const t = timers.shift();
      assert.ok(t, 'a timer should be pending');
      t.fn();
      await client.flush();
    },
  };
}

describe('configuration', () => {
  it('rejects bad keys and endpoints with a clear message', () => {
    const env = setup().client; // sanity: valid config works
    assert.ok(env);
    for (const apiKey of ['', 'nope', 'ua_short_x', `xx_abcdefgh_${'A'.repeat(43)}`]) {
      assert.throws(() => createClient({ apiKey, endpoint: ENDPOINT }, setupEnv()), /apiKey/);
    }
    for (const endpoint of ['', 'analytics.example.com', 'ftp://x.example']) {
      assert.throws(() => createClient({ apiKey: KEY, endpoint }, setupEnv()), /endpoint/);
    }
  });
});
function setupEnv(): Env {
  return setup().env;
}

describe('sending events', () => {
  it('batches events and posts them with the key header and no credentials', async () => {
    const t = setup();
    t.client.track('signup', { plan: 'pro' });
    t.client.page('/pricing?utm_source=secret#frag');
    assert.equal(t.calls.length, 0, 'nothing is sent immediately');
    assert.equal(t.client.pending(), 2);
    await t.fire();

    assert.equal(t.calls.length, 1);
    const call = t.calls[0]!;
    assert.equal(call.url, `${ENDPOINT}/v1/collect`);
    assert.equal(call.init.headers['x-api-key'], KEY);
    assert.equal(call.init.headers['content-type'], 'application/json');
    assert.equal(call.init.credentials, 'omit');
    assert.ok(!call.url.includes(KEY), 'the key is never in the URL');
    assert.match(call.body.anonymousId, ID);
    assert.deepEqual(call.body.context, { language: 'en-US' });
    const [a, b] = call.body.events;
    assert.deepEqual(
      { type: a!.type, name: a!.name, properties: a!.properties },
      { type: 'custom', name: 'signup', properties: { plan: 'pro' } },
    );
    assert.equal(b!.type, 'page_view');
    assert.equal(b!.path, '/pricing', 'query string and fragment never leave the browser');
    assert.match(b!.eventId, ID);
    assert.notEqual(a!.eventId, b!.eventId);
    assert.equal(a!.timestamp, '2026-12-14T12:00:00.000Z');
    assert.equal(t.client.pending(), 0);
  });

  it('flushes immediately when a full batch is waiting and splits large queues into batches', async () => {
    const t = setup({ maxBatchSize: 3 });
    for (let i = 0; i < 7; i++) t.client.track(`e${i}`);
    await t.client.flush();
    assert.deepEqual(t.calls.map((c) => c.body.events.length), [3, 3, 1]);
    assert.equal(t.client.pending(), 0);
  });

  it('keeps one anonymous id across batches and clients, and reset() makes a new one', async () => {
    const storage = new MemoryStorage();
    const a = setup({}, {}, storage);
    a.client.track('one');
    await a.client.flush();
    const b = setup({}, {}, storage); // "next page load"
    b.client.track('two');
    await b.client.flush();
    assert.equal(a.calls[0]!.body.anonymousId, b.calls[0]!.body.anonymousId);
    b.client.reset();
    b.client.track('three');
    await b.client.flush();
    assert.notEqual(b.calls[1]!.body.anonymousId, a.calls[0]!.body.anonymousId);
  });

  it('ignores invalid input instead of throwing', async () => {
    const t = setup();
    t.client.track('');
    t.client.track('   ');
    t.client.track('circular', (() => { const o: Record<string, unknown> = {}; o.self = o; return o; })());
    t.client.track('big', { blob: 'x'.repeat(40_000) });
    t.client.track('long-name-' + 'x'.repeat(200));
    await t.client.flush();
    const sent = t.calls.flatMap((c) => c.body.events);
    assert.equal(sent.length, 2, 'circular properties are dropped but the event is kept; the oversized one is dropped');
    assert.equal(sent[0]!.name, 'circular');
    assert.equal(sent[0]!.properties, undefined);
    assert.equal(sent[1]!.name.length, 100);
  });
});

describe('failures and retries', () => {
  it('retries network errors and 5xx with the SAME event ids and growing delays', async () => {
    const t = setup();
    t.responses.push(new Error('offline'), t.reply(503), t.reply(202));
    t.client.track('keep-me');
    await t.fire(); // network error
    assert.equal(t.client.pending(), 1);
    assert.equal(t.timers[0]!.ms, 1000);
    await t.fire(); // 503
    assert.equal(t.timers[0]!.ms, 2000);
    await t.fire(); // success
    assert.equal(t.client.pending(), 0);
    const ids = t.calls.map((c) => c.body.events[0]!.eventId);
    assert.equal(new Set(ids).size, 1, 'retries reuse the eventId so the server can deduplicate');
    assert.equal(t.timers.length, 0);
  });

  it('caps the delay and honours Retry-After on 429', async () => {
    const t = setup();
    t.responses.push(t.reply(429, {}, { 'retry-after': '30' }));
    t.client.track('x');
    await t.fire();
    assert.equal(t.timers[0]!.ms, 30_000);
    for (let i = 0; i < 12; i++) {
      t.responses.push(t.reply(500));
      await t.fire();
    }
    assert.ok(t.timers[0]!.ms <= 60_000 * 1.0001, 'exponential backoff is capped at one minute');
  });

  it('drops a batch the server will never accept (400/413) and carries on', async () => {
    const t = setup();
    t.responses.push(t.reply(400, {}));
    t.client.track('bad');
    await t.fire();
    assert.equal(t.client.pending(), 0);
    assert.equal(t.timers.length, 0, 'no retry timer');
    t.client.track('good');
    await t.fire();
    assert.equal(t.calls.length, 2);
  });

  it('stops for the page load on 401/403 and discards the queue', async () => {
    const t = setup();
    t.responses.push(t.reply(403, {}));
    t.client.track('first');
    t.client.track('second');
    await t.fire();
    assert.equal(t.client.pending(), 0);
    assert.equal(t.client.isEnabled(), false);
    t.client.track('ignored');
    assert.equal(t.client.pending(), 0);
    assert.equal(t.timers.length, 0);
  });

  it('keeps events that arrive while a request is in flight', async () => {
    const t = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.responses.push({ status: 202, headers: { get: () => null }, json: async () => { await gate; return {}; } });
    t.client.track('a');
    const sending = t.client.flush();
    t.client.track('b'); // arrives while 'a' is being sent
    release();
    await sending;
    assert.equal(t.client.pending(), 0, 'the same flush also sent the event that arrived meanwhile');
    assert.deepEqual(t.calls.map((c) => c.body.events.map((e) => e.name)), [['a'], ['b']]);
  });

  it('bounds memory: only the newest 1000 events are kept while offline', async () => {
    const t = setup({ flushIntervalMs: 60_000, maxBatchSize: 50 });
    t.responses.push(new Error('offline'));
    t.client.track('seed');
    await t.fire();
    for (let i = 0; i < 1200; i++) t.client.track(`e${i}`);
    assert.equal(t.client.pending(), 1000);
  });
});

describe('leaving the page', () => {
  it('persists the queue and sends it with keepalive', async () => {
    const t = setup();
    t.client.track('last-words');
    t.client.flushOnExit();
    assert.ok(t.storage.keys().some((k) => k.includes(':q:')), 'saved in case the request is cut off');
    await t.client.flush();
    assert.equal(t.calls[0]!.init.keepalive, true);
  });

  it('a later page load adopts, sends and removes events saved by an earlier one', async () => {
    const storage = new MemoryStorage();
    const first = setup({}, {}, storage);
    first.responses.push(new Error('offline'));
    first.client.track('unsent');
    await first.fire(); // failed → persisted
    const savedId = first.client.pending() === 1 ? 'ok' : 'missing';
    assert.equal(savedId, 'ok');

    const second = setup({}, {}, storage);
    assert.equal(second.client.pending(), 1, 'adopted from storage');
    assert.equal(storage.keys().filter((k) => k.includes(':q:')).length, 0, 'taken out of storage');
    await second.fire();
    assert.equal(second.calls[0]!.body.events[0]!.name, 'unsent');
  });

  it('discards stored events that are too old for the server and ignores corrupt data', () => {
    const storage = new MemoryStorage();
    const key = `ua:${KEY.slice(0, 11)}:q:tab1`;
    storage.setItem(key, JSON.stringify([{ eventId: 'old-event-1', type: 'custom', name: 'old', timestamp: '2026-12-01T00:00:00.000Z' }]));
    storage.setItem(`ua:${KEY.slice(0, 11)}:q:tab2`, '{not json');
    storage.setItem(`ua:${KEY.slice(0, 11)}:q:tab3`, JSON.stringify([{ nonsense: true }, 5, null]));
    const t = setup({}, {}, storage);
    assert.equal(t.client.pending(), 0);
  });
});

describe('privacy controls', () => {
  it('collects nothing until consent is granted when requireConsent is on', async () => {
    const t = setup({ requireConsent: true });
    t.client.track('before');
    assert.equal(t.client.pending(), 0);
    assert.equal(t.storage.keys().some((k) => k.endsWith(':aid')), false, 'no visitor id is created without consent');
    t.client.grantConsent();
    t.client.track('after');
    await t.client.flush();
    assert.deepEqual(t.calls[0]!.body.events.map((e) => e.name), ['after']);
  });

  it('revokeConsent() stops collection, drops the queue and forgets the visitor', async () => {
    const t = setup();
    t.client.track('queued');
    t.client.revokeConsent();
    assert.equal(t.client.pending(), 0);
    t.client.track('later');
    assert.equal(t.client.pending(), 0);
    assert.equal(t.storage.keys().some((k) => k.endsWith(':aid')), false);
    // The choice is remembered by the next page load.
    const next = setup({}, {}, t.storage);
    next.client.track('still off');
    assert.equal(next.client.pending(), 0);
    next.client.grantConsent();
    next.client.track('back on');
    assert.equal(next.client.pending(), 1);
  });

  it('respects Do Not Track / Global Privacy Control, unless told not to', () => {
    const on = setup({}, { doNotTrack: () => true });
    on.client.track('x');
    assert.equal(on.client.pending(), 0);
    assert.equal(on.client.isEnabled(), false);
    const off = setup({ respectDoNotTrack: false }, { doNotTrack: () => true });
    off.client.track('x');
    assert.equal(off.client.pending(), 1);
  });

  it('keeps working in memory when storage throws (private mode)', async () => {
    const broken: KV = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
      removeItem: () => { throw new Error('denied'); },
      keys: () => { throw new Error('denied'); },
    };
    const t = setup({}, { storage: broken });
    t.client.track('a');
    t.client.track('b');
    await t.client.flush();
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0]!.body.events.length, 2);
    t.client.track('c');
    await t.client.flush();
    assert.equal(t.calls[1]!.body.anonymousId, t.calls[0]!.body.anonymousId, 'id is stable within the page');
  });
});

describe('mobile events', () => {
  it('sends screen views with the screen name as the path, untouched', async () => {
    const t = setup();
    t.client.screen('  Checkout/Payment?step=2 ');
    await t.client.flush();
    const e = t.calls[0]!.body.events[0]!;
    assert.equal(e.type, 'screen_view');
    assert.equal(e.name, 'screen_view');
    assert.equal(e.path, 'Checkout/Payment?step=2'); // trimmed only: the server decides what to keep
  });

  it('sends lifecycle events and ignores empty names', async () => {
    const t = setup();
    t.client.lifecycle('app_opened');
    t.client.lifecycle('   ');
    t.client.screen('');
    await t.client.flush();
    assert.equal(t.calls[0]!.body.events.length, 1);
    assert.equal(t.calls[0]!.body.events[0]!.type, 'app_lifecycle');
    assert.equal(t.calls[0]!.body.events[0]!.name, 'app_opened');
  });

  it('merges device context with the language', async () => {
    const t = setup({}, { context: () => ({ os: 'Android', osVersion: '14', deviceType: 'mobile', appVersion: '2.3.1' }) });
    t.client.track('x');
    await t.client.flush();
    assert.deepEqual(t.calls[0]!.body.context, { os: 'Android', osVersion: '14', deviceType: 'mobile', appVersion: '2.3.1', language: 'en-US' });
  });
});
