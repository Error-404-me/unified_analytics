import { describe, expect, it } from 'vitest';
import { ApiError, createApiClient } from '../src/lib/api';

const jwt = (expSeconds: number) => `x.${btoa(JSON.stringify({ exp: expSeconds })).replace(/=+$/, '')}.y`;
const user = { id: 'u1', email: 'a@example.com', displayName: null };
const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(handler: (url: URL, init: RequestInit, call: number) => Response | Promise<Response>, clock = { now: 1_000_000 }) {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const fakeFetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ path: url.pathname, init });
    return handler(url, init, calls.length);
  }) as unknown as typeof fetch;
  const client = createApiClient({ baseUrl: 'http://api.test/', fetch: fakeFetch, now: () => clock.now, sleep: async () => undefined });
  return { client, calls, clock };
}

describe('api client auth', () => {
  it('signs in through the refresh cookie on start-up', async () => {
    const token = jwt(2000);
    const { client, calls } = setup(() => json(200, { accessToken: token, user }));
    await client.restore();
    expect(client.state).toEqual({ status: 'signedIn', user });
    expect(calls[0]?.path).toBe('/auth/refresh');
    expect(calls[0]?.init.credentials).toBe('include');
  });

  it('is signed out when there is no valid cookie', async () => {
    const { client } = setup(() => json(401, { error: { code: 'UNAUTHORIZED', message: 'no' } }));
    await client.restore();
    expect(client.state.status).toBe('signedOut');
  });

  it('shares one refresh between simultaneous callers', async () => {
    const token = jwt(2000);
    const { client, calls } = setup(() => json(200, { accessToken: token, user }));
    const results = await Promise.all([client.getToken(true), client.getToken(true), client.getToken(true)]);
    expect(results).toEqual([token, token, token]);
    expect(calls.filter((c) => c.path === '/auth/refresh')).toHaveLength(1);
  });

  it('sends the bearer token and retries once after a 401', async () => {
    const first = jwt(2000);
    const second = jwt(3000);
    let projectCalls = 0;
    const { client, calls } = setup((url) => {
      if (url.pathname === '/auth/login') return json(200, { accessToken: first, tokenType: 'Bearer', expiresIn: 900, user });
      if (url.pathname === '/auth/refresh') return json(200, { accessToken: second, user });
      projectCalls++;
      return projectCalls === 1 ? json(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }) : json(200, { projects: [] });
    });
    await client.login('a@example.com', 'pw');
    await expect(client.projects.list()).resolves.toEqual([]);
    const projectRequests = calls.filter((c) => c.path === '/projects');
    expect((projectRequests[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${first}`);
    expect((projectRequests[1]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${second}`);
  });

  it('refreshes before a token that is about to expire is used', async () => {
    const clock = { now: 1_000_000 };
    const soon = jwt(1_000_000 / 1000 + 10);
    const later = jwt(1_000_000 / 1000 + 900);
    const { client, calls } = setup((url) => {
      if (url.pathname === '/auth/login') return json(200, { accessToken: soon, user });
      if (url.pathname === '/auth/refresh') return json(200, { accessToken: later, user });
      return json(200, { projects: [] });
    }, clock);
    await client.login('a@example.com', 'pw');
    await client.projects.list();
    expect(calls.map((c) => c.path)).toEqual(['/auth/login', '/auth/refresh', '/projects']);
  });

  it('reports a friendly NETWORK error when the API is down', async () => {
    const client = createApiClient({ baseUrl: 'http://api.test', fetch: (async () => { throw new TypeError('failed'); }) as unknown as typeof fetch, sleep: async () => undefined });
    await expect(client.login('a@example.com', 'pw')).rejects.toMatchObject({ status: 0, code: 'NETWORK' });
  });

  it('waits and retries when another tab is rotating the cookie', async () => {
    const token = jwt(2000);
    let n = 0;
    const { client, calls } = setup(() => (++n === 1 ? json(401, { error: { code: 'REFRESH_IN_PROGRESS', message: 'retry' } }) : json(200, { accessToken: token, user })));
    await client.restore();
    expect(client.state.status).toBe('signedIn');
    expect(calls).toHaveLength(2);
  });

  it('raises ApiError with the server code on failures', async () => {
    const { client } = setup(() => json(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Wrong.' } }));
    await expect(client.login('a@example.com', 'bad')).rejects.toBeInstanceOf(ApiError);
    await expect(client.login('a@example.com', 'bad')).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
  });
});
