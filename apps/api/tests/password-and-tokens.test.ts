import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hashPassword, needsRehash, verifyPassword } from '../src/utils/password.js';
import { generateApiKey, looksLikeApiKey, sha256Hex } from '../src/utils/tokens.js';

describe('password hashing (Argon2id)', () => {
  it('produces a PHC-format argon2id hash that never contains the password', async () => {
    const hash = await hashPassword('correct horse battery staple');
    assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.ok(!hash.includes('correct horse'));
  });

  it('verifies the right password and rejects wrong ones', async () => {
    const hash = await hashPassword('s3cret-passphrase!');
    assert.equal(await verifyPassword('s3cret-passphrase!', hash), true);
    assert.equal(await verifyPassword('s3cret-passphrase?', hash), false);
    assert.equal(await verifyPassword('', hash), false);
  });

  it('uses a different salt every time', async () => {
    const [a, b] = await Promise.all([hashPassword('same-password-123'), hashPassword('same-password-123')]);
    assert.notEqual(a, b);
  });

  it('returns false (does not throw) for malformed hashes', async () => {
    assert.equal(await verifyPassword('x', 'not-a-hash'), false);
    assert.equal(await verifyPassword('x', '$argon2id$v=19$m=1,t=1,p=1$$'), false);
  });

  it('flags hashes with weaker parameters for rehashing', async () => {
    assert.equal(needsRehash(await hashPassword('anything-long-enough')), false);
    assert.equal(needsRehash('$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g'), true);
    assert.equal(needsRehash('garbage'), true);
  });
});

describe('tracking API key generation', () => {
  it('generates keys of the documented shape, with a matching SHA-256 hash', () => {
    const key = generateApiKey();
    assert.match(key.secret, /^ua_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    assert.ok(looksLikeApiKey(key.secret));
    assert.equal(key.prefix, key.secret.slice(0, 11));
    assert.equal(key.hash, sha256Hex(key.secret));
    assert.match(key.hash, /^[0-9a-f]{64}$/);
  });

  it('never repeats', () => {
    const secrets = new Set(Array.from({ length: 200 }, () => generateApiKey().secret));
    assert.equal(secrets.size, 200);
  });

  it('rejects malformed keys cheaply', () => {
    for (const bad of ['', 'ua_', 'ua_abcdefgh', 'ua_abcdefgh_short', 'xx_abcdefgh_' + 'a'.repeat(43), "ua_abcdefgh_" + "a'".repeat(21) + 'a']) {
      assert.equal(looksLikeApiKey(bad), false, bad);
    }
  });
});
