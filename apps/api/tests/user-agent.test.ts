import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseUserAgent } from '../src/utils/user-agent.js';

const cases: [string, string, Partial<ReturnType<typeof parseUserAgent>>][] = [
  [
    'Chrome on Windows',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    { browser: 'Chrome', browserVersion: '126', os: 'Windows', osVersion: '10', deviceType: 'desktop' },
  ],
  [
    'Edge on Windows (also says Chrome)',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.87',
    { browser: 'Edge', browserVersion: '126', os: 'Windows', deviceType: 'desktop' },
  ],
  [
    'Opera',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 OPR/111.0.0.0',
    { browser: 'Opera', browserVersion: '111' },
  ],
  [
    'Firefox on Linux',
    'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
    { browser: 'Firefox', browserVersion: '127', os: 'Linux', osVersion: null, deviceType: 'desktop' },
  ],
  [
    'Safari on macOS',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
    { browser: 'Safari', browserVersion: '17', os: 'macOS', osVersion: null, deviceType: 'desktop' },
  ],
  [
    'Safari on iPhone',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    { browser: 'Safari', browserVersion: '17', os: 'iOS', osVersion: '17', deviceType: 'mobile' },
  ],
  [
    'Safari on iPad',
    'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    { os: 'iOS', osVersion: '17', deviceType: 'tablet' },
  ],
  [
    'Chrome on iPhone (CriOS)',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.153 Mobile/15E148 Safari/604.1',
    { browser: 'Chrome', browserVersion: '126', os: 'iOS', deviceType: 'mobile' },
  ],
  [
    'Chrome on an Android phone',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    { browser: 'Chrome', os: 'Android', osVersion: '14', deviceType: 'mobile' },
  ],
  [
    'Chrome on an Android tablet (no "Mobile")',
    'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    { os: 'Android', osVersion: '13', deviceType: 'tablet' },
  ],
  [
    'Samsung Internet',
    'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
    { browser: 'Samsung Internet', browserVersion: '25', deviceType: 'mobile' },
  ],
  [
    'ChromeOS',
    'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    { os: 'ChromeOS', deviceType: 'desktop' },
  ],
];

describe('parseUserAgent', () => {
  for (const [label, ua, expected] of cases) {
    it(label, () => {
      assert.deepEqual({ ...parseUserAgent(ua) }, { ...parseUserAgent(ua), ...expected });
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(parseUserAgent(ua)[key as keyof ReturnType<typeof parseUserAgent>], value, key);
      }
    });
  }

  it('returns all nulls for unknown or missing agents instead of guessing', () => {
    const none = { deviceType: null, os: null, osVersion: null, browser: null, browserVersion: null };
    assert.deepEqual(parseUserAgent('curl/8.4.0'), none);
    assert.deepEqual(parseUserAgent(''), none);
    assert.deepEqual(parseUserAgent(undefined), none);
    assert.deepEqual(parseUserAgent(null), none);
  });

  it('survives absurdly long input', () => {
    const result = parseUserAgent('A'.repeat(100_000));
    assert.equal(result.browser, null);
  });
});
