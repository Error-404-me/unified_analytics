import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { sha256Hex } from '../src/utils/tokens.js';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

describe('project API keys', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;
  let projectA: string;
  let projectB: string;

  const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: bearer(token), ...(payload && { payload }) });
  const verify = (key: string | undefined) =>
    app.inject({ method: 'GET', url: '/v1/verify', headers: key === undefined ? {} : { 'x-api-key': key } });
  const createKey = (projectId: string, payload: object = { name: 'test key' }) =>
    admin('POST', `/projects/${projectId}/api-keys`, payload);

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
    projectA = (await admin('POST', '/projects', { name: 'Project A', platform: 'website' })).json().project.id;
    projectB = (await admin('POST', '/projects', { name: 'Project B', platform: 'ios' })).json().project.id;
  });
  after(async () => app.close());

  it('requires dashboard authentication to manage keys', async () => {
    for (const [method, url] of [
      ['POST', `/projects/${projectA}/api-keys`],
      ['GET', `/projects/${projectA}/api-keys`],
      ['DELETE', `/projects/${projectA}/api-keys/00000000-0000-4000-8000-000000000000`],
    ] as const) {
      assert.equal((await app.inject({ method, url, payload: { name: 'x' } })).statusCode, 401, `${method} ${url}`);
    }
  });

  it('creates a key, shows the secret once, and stores only its hash', async () => {
    const res = await createKey(projectA, { name: 'production site' });
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers['cache-control'], 'no-store');
    const { key, secret } = res.json();
    assert.match(secret, /^ua_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    assert.equal(key.prefix, secret.slice(0, 11));
    assert.equal(key.status, 'active');
    assert.ok(!('keyHash' in key) && !('secret' in key));

    const { rows } = await app.pgPool.query('SELECT key_hash, key_prefix FROM project_api_keys WHERE id = $1', [key.id]);
    assert.equal(rows[0].key_hash, sha256Hex(secret));
    assert.ok(!JSON.stringify(rows[0]).includes(secret.slice(12)), 'secret part is never stored');

    const listed = await admin('GET', `/projects/${projectA}/api-keys`);
    assert.equal(listed.statusCode, 200);
    assert.ok(!listed.body.includes(secret), 'list never reveals the secret');
    assert.ok(listed.json().keys.some((k: { id: string }) => k.id === key.id));
  });

  it('validates key creation input (400)', async () => {
    assert.equal((await createKey(projectA, {})).statusCode, 400);
    assert.equal((await createKey(projectA, { name: 'x', expiresAt: '2000-01-01T00:00:00Z' })).statusCode, 400);
    assert.equal((await createKey(projectA, { name: 'x', extra: 1 })).statusCode, 400);
    assert.equal((await createKey('not-a-uuid')).statusCode, 400);
    assert.equal((await createKey('00000000-0000-4000-8000-000000000000')).statusCode, 404);
    assert.equal((await createKey(projectA, { name: 'ok', expiresAt: '2099-01-01T00:00:00Z' })).statusCode, 201);
  });

  describe('verifying tracking keys', () => {
    it('accepts a valid key and reports which project it belongs to', async () => {
      const { secret, key } = (await createKey(projectA, { name: 'verify me' })).json();
      const res = await verify(secret);
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().valid, true);
      assert.equal(res.json().project.id, projectA);

      const listed = (await admin('GET', `/projects/${projectA}/api-keys`)).json().keys as { id: string; lastUsedAt: string | null }[];
      assert.ok(listed.find((k) => k.id === key.id)?.lastUsedAt, 'lastUsedAt recorded');
    });

    it('rejects missing, malformed and unknown keys identically (401)', async () => {
      const bodies = new Set<string>();
      for (const candidate of [undefined, '', 'garbage', `ua_abcdefgh_${'A'.repeat(43)}`]) {
        const res = await verify(candidate);
        assert.equal(res.statusCode, 401);
        assert.equal(res.json().error.code, 'INVALID_API_KEY');
        bodies.add(res.body);
      }
      assert.equal(bodies.size, 1, 'all failures look the same');
    });

    it('can NEVER be used to reach the dashboard API', async () => {
      const { secret } = (await createKey(projectA, { name: 'sdk key' })).json();
      for (const headers of [{ authorization: `Bearer ${secret}` }, { 'x-api-key': secret }]) {
        for (const [method, url] of [
          ['GET', '/projects'],
          ['GET', `/projects/${projectA}`],
          ['GET', `/projects/${projectA}/api-keys`],
          ['GET', '/auth/me'],
        ] as const) {
          const res = await app.inject({ method, url, headers });
          assert.equal(res.statusCode, 401, `${method} ${url}`);
        }
      }
    });

    it('stops working immediately when revoked, and revoking twice is harmless', async () => {
      const { secret, key } = (await createKey(projectA, { name: 'to revoke' })).json();
      assert.equal((await verify(secret)).statusCode, 200);

      const revoked = await admin('DELETE', `/projects/${projectA}/api-keys/${key.id}`);
      assert.equal(revoked.statusCode, 200);
      assert.equal(revoked.json().key.status, 'revoked');
      assert.equal((await verify(secret)).statusCode, 401);

      const again = await admin('DELETE', `/projects/${projectA}/api-keys/${key.id}`);
      assert.equal(again.statusCode, 200);
      assert.equal(again.json().key.revokedAt, revoked.json().key.revokedAt);
    });

    it('stops working when the key expires', async () => {
      const { secret, key } = (await createKey(projectA, { name: 'short lived', expiresAt: '2099-01-01T00:00:00Z' })).json();
      assert.equal((await verify(secret)).statusCode, 200);
      await app.pgPool.query(`UPDATE project_api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1`, [key.id]);
      assert.equal((await verify(secret)).statusCode, 401);
      const listed = (await admin('GET', `/projects/${projectA}/api-keys`)).json().keys as { id: string; status: string }[];
      assert.equal(listed.find((k) => k.id === key.id)?.status, 'expired');
    });

    it('stops working while its project is paused or archived', async () => {
      const proj = (await admin('POST', '/projects', { name: 'Pausable', platform: 'android' })).json().project.id;
      const { secret } = (await createKey(proj, { name: 'k' })).json();
      assert.equal((await verify(secret)).statusCode, 200);

      await admin('PATCH', `/projects/${proj}`, { status: 'paused' });
      assert.equal((await verify(secret)).statusCode, 401);
      await admin('PATCH', `/projects/${proj}`, { status: 'active' });
      assert.equal((await verify(secret)).statusCode, 200);

      await admin('DELETE', `/projects/${proj}`);
      assert.equal((await verify(secret)).statusCode, 401);
      const blocked = await createKey(proj, { name: 'new' });
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().error.code, 'PROJECT_ARCHIVED');
    });
  });

  describe('project isolation', () => {
    it('cannot revoke or see another project\'s key through the wrong project URL', async () => {
      const { key, secret } = (await createKey(projectA, { name: 'belongs to A' })).json();

      const wrongProject = await admin('DELETE', `/projects/${projectB}/api-keys/${key.id}`);
      assert.equal(wrongProject.statusCode, 404);
      assert.equal((await verify(secret)).statusCode, 200, 'still valid');

      const listB = (await admin('GET', `/projects/${projectB}/api-keys`)).json().keys as { id: string }[];
      assert.ok(!listB.some((k) => k.id === key.id));
    });

    it('a key only identifies its own project', async () => {
      const keyB = (await createKey(projectB, { name: 'B key' })).json().secret as string;
      assert.equal((await verify(keyB)).json().project.id, projectB);
    });
  });

  it('limits a project to 10 active keys', async () => {
    const proj = (await admin('POST', '/projects', { name: 'Many Keys', platform: 'ios' })).json().project.id;
    for (let i = 0; i < 10; i++) assert.equal((await createKey(proj, { name: `k${i}` })).statusCode, 201);
    const over = await createKey(proj, { name: 'one too many' });
    assert.equal(over.statusCode, 409);
    assert.equal(over.json().error.code, 'KEY_LIMIT_REACHED');
  });
});
