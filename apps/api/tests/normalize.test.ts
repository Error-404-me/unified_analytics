import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkProperties,
  containsCardNumber,
  countryFromHeaders,
  isCleanString,
  isSensitiveKey,
  normalizePath,
  normalizeReferrer,
} from '../src/modules/events/normalize.js';

describe('isCleanString', () => {
  it('accepts normal text, accents and emoji', () => {
    for (const ok of ['hello', 'Ñandú', '日本語', 'party 🎉', '']) assert.equal(isCleanString(ok), true, ok);
  });
  it('rejects NUL characters and unpaired surrogates (PostgreSQL cannot store them)', () => {
    assert.equal(isCleanString('a\u0000b'), false);
    assert.equal(isCleanString('\ud800'), false);
    assert.equal(isCleanString('x\udc00y'), false);
  });
});

describe('isSensitiveKey', () => {
  it('flags passwords, tokens, keys and payment fields in any casing or style', () => {
    for (const key of ['password', 'Password', 'user_password', 'authToken', 'access-token', 'api_key', 'apiKey', 'creditCard', 'card_number', 'client_secret', 'ssn', 'pin', 'cvv', 'IBAN']) {
      assert.equal(isSensitiveKey(key), true, key);
    }
  });
  it('does not flag ordinary analytics properties', () => {
    for (const key of ['className', 'plan', 'button_id', 'pinned', 'sessionLength', 'topic', 'business', 'price', 'currency', 'screen']) {
      assert.equal(isSensitiveKey(key), false, key);
    }
  });
});

describe('containsCardNumber', () => {
  it('detects Luhn-valid card numbers, with or without separators', () => {
    assert.equal(containsCardNumber('4111111111111111'), true);
    assert.equal(containsCardNumber('card 4111 1111 1111 1111 exp'), true);
    assert.equal(containsCardNumber('4111-1111-1111-1111'), true);
  });
  it('ignores other long numbers', () => {
    assert.equal(containsCardNumber('4111111111111112'), false); // fails Luhn
    assert.equal(containsCardNumber('order 123456789012'), false); // 12 digits
    assert.equal(containsCardNumber('+63 917 123 4567'), false); // phone
    assert.equal(containsCardNumber('no digits here'), false);
  });
});

describe('checkProperties', () => {
  it('accepts typical properties, including nesting, arrays and unicode', () => {
    assert.equal(checkProperties({}), null);
    assert.equal(checkProperties({ plan: 'pro', price: 9.99, trial: false, tags: ['a', 'b'], ui: { theme: 'dark', size: { w: 1, h: 2 } }, note: 'héllo 🎉', none: null }), null);
  });
  it('rejects sensitive key names at any depth with SENSITIVE_PROPERTY', () => {
    assert.equal(checkProperties({ password: 'x' })?.code, 'SENSITIVE_PROPERTY');
    assert.equal(checkProperties({ user: { profile: { apiKey: 'x' } } })?.code, 'SENSITIVE_PROPERTY');
  });
  it('rejects card numbers hidden in values', () => {
    assert.equal(checkProperties({ note: 'my card is 4111 1111 1111 1111' })?.code, 'SENSITIVE_PROPERTY');
    assert.equal(checkProperties({ list: ['fine', '4111111111111111'] })?.code, 'SENSITIVE_PROPERTY');
  });
  it('rejects characters the database cannot store', () => {
    assert.equal(checkProperties({ a: 'x\u0000y' })?.code, 'INVALID_PROPERTIES');
    assert.equal(checkProperties({ 'bad\u0000key': 1 })?.code, 'INVALID_PROPERTIES');
    assert.equal(checkProperties({ a: ['\ud800'] })?.code, 'INVALID_PROPERTIES');
  });
  it('enforces depth, key count, key length and size limits', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 6; i++) deep = { n: deep };
    assert.equal(checkProperties(deep)?.code, 'INVALID_PROPERTIES');

    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 1]));
    assert.equal(checkProperties(many)?.code, 'INVALID_PROPERTIES');

    assert.equal(checkProperties({ ['k'.repeat(65)]: 1 })?.code, 'INVALID_PROPERTIES');
    assert.equal(checkProperties({ '': 1 })?.code, 'INVALID_PROPERTIES');

    assert.equal(checkProperties({ blob: 'x'.repeat(9_000) })?.code, 'INVALID_PROPERTIES');
    assert.equal(checkProperties({ blob: 'x'.repeat(8_000) }), null);
  });
  it('keeps anything it accepts safely under the database 16 KiB limit (jsonb text form)', () => {
    // Worst case for jsonb's extra spaces: lots of tiny keys. 100 keys is the cap.
    const tiny = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
    assert.equal(checkProperties(tiny), null);
    assert.ok(Buffer.byteLength(JSON.stringify(tiny)) * 1.5 < 16_384);
  });
});

describe('normalizePath', () => {
  it('strips query strings and fragments for websites', () => {
    assert.equal(normalizePath('/reset?token=abc', 'website'), '/reset');
    assert.equal(normalizePath('/a/b#section', 'website'), '/a/b');
    assert.equal(normalizePath('/a/b?x=1#y', 'website'), '/a/b');
    assert.equal(normalizePath('?x=1', 'website'), '/');
    assert.equal(normalizePath('  /padded  ', 'website'), '/padded');
  });
  it('reduces absolute URLs to their path', () => {
    assert.equal(normalizePath('https://example.com/pricing?plan=pro#x', 'website'), '/pricing');
    assert.equal(normalizePath('https://example.com', 'website'), '/');
  });
  it('keeps mobile screen names exactly as given (only trimmed)', () => {
    assert.equal(normalizePath('Settings > Profile', 'android'), 'Settings > Profile');
    assert.equal(normalizePath(' Q&A #1?x ', 'ios'), 'Q&A #1?x');
  });
  it('caps the length', () => {
    assert.equal(normalizePath('/' + 'a'.repeat(5_000), 'website').length, 2_048);
  });
});

describe('normalizeReferrer', () => {
  it('keeps origin + path and the domain, dropping query and fragment', () => {
    assert.deepEqual(normalizeReferrer('https://News.Example/post/1?utm=a&email=x@y.z#top', 'site.example'), {
      referrer: 'https://news.example/post/1',
      domain: 'news.example',
    });
  });
  it('treats the site’s own host as internal navigation (no referrer)', () => {
    assert.deepEqual(normalizeReferrer('https://site.example/other', 'site.example'), { referrer: null, domain: null });
  });
  it('ignores missing, non-http and malformed referrers', () => {
    const none = { referrer: null, domain: null };
    assert.deepEqual(normalizeReferrer(undefined, null), none);
    assert.deepEqual(normalizeReferrer('javascript:alert(1)', null), none);
    assert.deepEqual(normalizeReferrer('android-app://com.google.android.gm', null), none);
    assert.deepEqual(normalizeReferrer('not a url', null), none);
  });
});

describe('countryFromHeaders', () => {
  it('is null unless the proxy is trusted', () => {
    assert.equal(countryFromHeaders({ 'cf-ipcountry': 'PH' }, false), null);
  });
  it('reads and upper-cases valid codes', () => {
    assert.equal(countryFromHeaders({ 'cf-ipcountry': 'ph' }, true), 'PH');
    assert.equal(countryFromHeaders({ 'x-vercel-ip-country': 'US' }, true), 'US');
  });
  it('ignores unknown/invalid values', () => {
    for (const bad of ['XX', 'T1', 'ZZ', 'USA', '1', '', ' ']) assert.equal(countryFromHeaders({ 'cf-ipcountry': bad }, true), null, bad);
    assert.equal(countryFromHeaders({}, true), null);
  });
});
