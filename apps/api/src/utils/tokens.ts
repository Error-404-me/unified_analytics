import { createHash, randomBytes } from 'node:crypto';

/** Lowercase hex SHA-256. Used to store tokens and API keys without keeping the secret. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** A random 256-bit token, URL-safe. Used for refresh tokens. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface GeneratedApiKey {
  /** The full key. Shown to the owner ONCE; never stored. */
  secret: string;
  /** Non-secret identifier shown in the dashboard, e.g. "ua_k3x9a2bq". */
  prefix: string;
  /** SHA-256 of the full key, the only thing stored. */
  hash: string;
}

const PREFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Tracking key format:  ua_<8 chars>_<43 chars of randomness>
 * The 8-char part is only a label. Security comes from the 256-bit random part.
 */
export function generateApiKey(): GeneratedApiKey {
  const labelBytes = randomBytes(8);
  let label = '';
  for (const byte of labelBytes) label += PREFIX_ALPHABET[byte % PREFIX_ALPHABET.length];
  const prefix = `ua_${label}`;
  const secret = `${prefix}_${randomBytes(32).toString('base64url')}`;
  return { secret, prefix, hash: sha256Hex(secret) };
}

/** Quick shape check so obviously invalid keys never reach the database. */
export function looksLikeApiKey(value: string): boolean {
  return /^ua_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/.test(value);
}
