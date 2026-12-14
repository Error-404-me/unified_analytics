/**
 * Sanitising helpers for untrusted tracking input. Everything here exists to
 * guarantee that (a) data we store is clean and privacy-friendly and (b) no
 * client payload can make a database write fail halfway through a batch.
 */

// A lone UTF-16 surrogate cannot be stored by PostgreSQL (jsonb rejects it).
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * True when a string can be stored safely. PostgreSQL text and jsonb cannot
 * contain the NUL character (\u0000) or unpaired surrogates; either would make
 * an INSERT fail, so such input is rejected up front instead.
 */
export function isCleanString(value: string): boolean {
  return !value.includes('\u0000') && !LONE_SURROGATE.test(value);
}

/** Control characters (tabs, newlines, escape codes...) do not belong in names. */
export const hasControlCharacters = (value: string): boolean => /[\u0000-\u001f\u007f]/.test(value);

// ---------------------------------------------------------------------------
// Event properties
// ---------------------------------------------------------------------------

/** Serialized size cap. Deliberately half of the database's 16 KiB check, because
 *  PostgreSQL's jsonb text form is longer than JSON.stringify's (it adds spaces). */
export const MAX_PROPERTIES_BYTES = 8_192;
const MAX_DEPTH = 4;
const MAX_TOTAL_KEYS = 100;
const MAX_KEY_LENGTH = 64;

/** Key fragments that strongly suggest a secret or payment/personal identifier. */
const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'authorization',
  'creditcard',
  'cardnumber',
  'cardno',
  'socialsecurity',
];
/** Short names that are only sensitive when they are the WHOLE key ("className" is fine). */
const SENSITIVE_EXACT_KEYS = new Set(['ssn', 'pwd', 'pin', 'cvv', 'cvc', 'iban']);

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_EXACT_KEYS.has(normalized) || SENSITIVE_KEY_FRAGMENTS.some((part) => normalized.includes(part));
}

/** Luhn checksum, used to spot payment card numbers pasted into free text. */
function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

export function containsCardNumber(text: string): boolean {
  for (const match of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    const digits = match[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
  }
  return false;
}

export interface PropertyProblem {
  code: 'INVALID_PROPERTIES' | 'SENSITIVE_PROPERTY';
  message: string;
}

/**
 * Checks user-defined event properties. This is a safety net, NOT a guarantee:
 * it blocks obviously sensitive key names and card numbers, but cannot know
 * what your values mean. Never send personal data in properties on purpose.
 */
export function checkProperties(properties: Record<string, unknown>): PropertyProblem | null {
  let totalKeys = 0;
  const invalid = (message: string): PropertyProblem => ({ code: 'INVALID_PROPERTIES', message });

  const walk = (value: unknown, depth: number): PropertyProblem | null => {
    if (depth > MAX_DEPTH) return invalid(`Properties are nested too deeply (max ${MAX_DEPTH} levels).`);
    if (typeof value === 'string') {
      if (!isCleanString(value)) return invalid('A property value contains invalid characters.');
      if (containsCardNumber(value)) {
        return { code: 'SENSITIVE_PROPERTY', message: 'A property value looks like a payment card number.' };
      }
      return null;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (++totalKeys > MAX_TOTAL_KEYS) return invalid(`Too many properties (max ${MAX_TOTAL_KEYS} in total).`);
        const problem = walk(item, depth + 1);
        if (problem) return problem;
      }
      return null;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (++totalKeys > MAX_TOTAL_KEYS) return invalid(`Too many properties (max ${MAX_TOTAL_KEYS} in total).`);
        if (key.length === 0 || key.length > MAX_KEY_LENGTH) return invalid(`Property names must be 1-${MAX_KEY_LENGTH} characters.`);
        if (!isCleanString(key)) return invalid('A property name contains invalid characters.');
        if (isSensitiveKey(key)) {
          return {
            code: 'SENSITIVE_PROPERTY',
            message: `Property name "${key.slice(0, 40)}" looks sensitive (password, token, card, ...). Rename it or do not send it.`,
          };
        }
        const problem = walk(inner, depth + 1);
        if (problem) return problem;
      }
      return null;
    }
    // number, boolean, null
    return null;
  };

  const problem = walk(properties, 0);
  if (problem) return problem;
  if (Buffer.byteLength(JSON.stringify(properties), 'utf8') > MAX_PROPERTIES_BYTES) {
    return invalid(`Properties are too large (max ${MAX_PROPERTIES_BYTES} bytes as JSON).`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Paths and referrers
// ---------------------------------------------------------------------------

/**
 * Websites: keep only the URL path. Query strings and fragments are dropped
 * because they often carry tokens, emails or other personal data
 * ("/reset?token=..."). An absolute URL is reduced to its path.
 * Mobile apps: the value is a screen name, kept as typed (trimmed).
 */
export function normalizePath(raw: string, platform: 'website' | 'android' | 'ios' | 'react_native'): string {
  let path = raw.trim();
  if (platform !== 'website') return path.slice(0, 2048);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      /* keep the original and strip below */
    }
  }
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  if (path === '') path = '/';
  return path.slice(0, 2048);
}

export function hostOf(origin: string | undefined): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export interface NormalizedReferrer {
  referrer: string | null;
  domain: string | null;
}

/**
 * Stores the referrer as origin + path (no query string or fragment) plus its
 * domain. A referrer from the site's own host is internal navigation, not a
 * traffic source, so it is dropped.
 */
export function normalizeReferrer(raw: string | undefined, ownHost: string | null): NormalizedReferrer {
  const none = { referrer: null, domain: null };
  if (!raw) return none;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return none;
    const host = url.hostname.toLowerCase();
    if (ownHost && host === ownHost) return none;
    return { referrer: `${url.origin}${url.pathname}`.slice(0, 2048), domain: host.slice(0, 255) };
  } catch {
    return none;
  }
}

/** Reads a country from a CDN/proxy header. Only used when TRUST_PROXY is on; no IP is ever stored. */
export function countryFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  trustProxy: boolean,
): string | null {
  if (!trustProxy) return null;
  const raw = headers['cf-ipcountry'] ?? headers['x-vercel-ip-country'];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.toUpperCase();
  if (!value || !/^[A-Z]{2}$/.test(value)) return null;
  // Cloudflare/others use these for "unknown" and "Tor".
  return value === 'XX' || value === 'T1' || value === 'ZZ' ? null : value;
}
