import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { createMobileClient, type AsyncKV, type AppStateLike } from '../../../packages/react-native-sdk/src/sdk.js';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

/** The real React Native SDK logic talking to a real listening API, like an app on a phone (no Origin header). */
describe('React Native SDK against the real API', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let base: string;
  let token: string;
  let projectId: string;
  let key: string;

  const disk = (): AsyncKV => {
    const m = new Map<string, string>();
    return {
      getItem: async (k) => m.get(k) ?? null,
      setItem: async (k, v) => void m.set(k, v),
      removeItem: async (k) => void m.delete(k),
      getAllKeys: async () => [...m.keys()],
    };
  };
  const appState = (): AppStateLike => ({ currentState: 'active', addEventListener: () => ({ remove: () => undefined }) });
  const phone = (apiKey: string, storage = disk()) =>
    createMobileClient(
      { apiKey, endpoint: base, appVersion: '2.3.1', language: 'en-US' },
      { storage, appState: appState(), platform: { os: 'android', version: 34, isTablet: false }, fetch: (url, init) => fetch(url, init) as never },
    );
  const get = async (path: string) => (await app.inject({ method: 'GET', url: path, headers: bearer(token) })).json();

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
    const p = await app.inject({ method: 'POST', url: '/projects', headers: bearer(token), payload: { name: 'Phone app', platform: 'react_native', allowedOrigins: [] } });
    assert.equal(p.statusCode, 201, p.body);
    projectId = p.json().project.id as string;
    const k = await app.inject({ method: 'POST', url: `/projects/${projectId}/api-keys`, headers: bearer(token), payload: { name: 'sdk' } });
    key = k.json().secret as string;
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  after(async () => app.close());

  it('stores screens, lifecycle events and device details, and counts them in analytics', async () => {
    const c = await phone(key);
    c.screen('Home');
    c.screen('Product/42', { from: 'search' });
    c.track('add_to_cart', { sku: 'A1' });
    await c.flush();
    assert.equal(c.pending(), 0);
    c.destroy();

    const summary = await get(`/projects/${projectId}/analytics/summary?range=24h`);
    assert.equal(summary.current.visitors, 1);
    assert.equal(summary.current.sessions, 1);
    assert.equal(summary.current.pageViews, 2, 'screen views count as page views');
    assert.equal(summary.current.events, 4, '2 screens + 1 custom + app_opened');

    const os = await get(`/projects/${projectId}/analytics/audience?range=24h&by=os`);
    assert.deepEqual(os.items.map((i: { value: string }) => i.value), ['Android']);
    const version = await get(`/projects/${projectId}/analytics/audience?range=24h&by=app_version`);
    assert.equal(version.items[0].value, '2.3.1');
    const device = await get(`/projects/${projectId}/analytics/audience?range=24h&by=device_type`);
    assert.equal(device.items[0].value, 'mobile');

    const pages = await get(`/projects/${projectId}/analytics/pages?range=24h`);
    assert.deepEqual(pages.pages.map((p: { path: string }) => p.path).sort(), ['Home', 'Product/42']);
  });

  it('a wrong key is refused and the SDK stops quietly', async () => {
    const c = await phone(`ua_abcdefgh_${'B'.repeat(43)}`);
    c.screen('Home');
    await c.flush();
    assert.equal(c.pending(), 0);
    assert.equal(c.isEnabled(), false);
    c.destroy();
  });

  it('mobile projects refuse requests that look like a website', async () => {
    const response = await fetch(`${base}/v1/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, origin: 'https://evil.example' },
      body: JSON.stringify({ anonymousId: 'abcdefgh12345678', events: [{ eventId: 'evt00000001', type: 'custom', name: 'x' }] }),
    });
    assert.equal(response.status, 403);
  });
});
