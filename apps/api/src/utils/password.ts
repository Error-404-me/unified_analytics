import { argon2 as argon2Callback, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

/**
 * Argon2id password hashing using Node's built-in crypto (Node 24.7+), so no
 * native add-on has to be installed or allowed by Windows application control.
 *
 * Parameters follow OWASP's minimum recommendation for Argon2id
 * (19 MiB memory, 2 passes, 1 lane). Raise them if your server is fast.
 * Hashes are stored in the standard PHC string format, which records the
 * parameters, so they can be raised later and old hashes still verify.
 */
const argon2 = promisify(argon2Callback);

const PARAMS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;
const SALT_BYTES = 16;

type Params = { memory: number; passes: number; parallelism: number; tagLength: number };

async function derive(password: string, salt: Buffer, params: Params): Promise<Buffer> {
  return argon2('argon2id', {
    message: Buffer.from(password, 'utf8'),
    nonce: salt,
    ...params,
  });
}

/** Hashes a password into a PHC string: $argon2id$v=19$m=..,t=..,p=..$salt$hash */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, PARAMS);
  return `$argon2id$v=19$m=${PARAMS.memory},t=${PARAMS.passes},p=${PARAMS.parallelism}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

interface ParsedHash {
  params: Params;
  salt: Buffer;
  hash: Buffer;
}

function parseHash(encoded: string): ParsedHash | null {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(encoded);
  if (!match) return null;
  const hash = Buffer.from(match[5]!, 'base64url');
  return {
    params: {
      memory: Number(match[1]),
      passes: Number(match[2]),
      parallelism: Number(match[3]),
      tagLength: hash.length,
    },
    salt: Buffer.from(match[4]!, 'base64url'),
    hash,
  };
}

/** Constant-time password check. Returns false (never throws) for malformed hashes. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed.params);
  return candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
}

/** True when a stored hash uses weaker parameters than the current settings. */
export function needsRehash(encoded: string): boolean {
  const parsed = parseHash(encoded);
  if (!parsed) return true;
  return (
    parsed.params.memory < PARAMS.memory ||
    parsed.params.passes < PARAMS.passes ||
    parsed.params.parallelism !== PARAMS.parallelism
  );
}

/**
 * A valid hash of a random password, computed once at startup. Verifying
 * against it when a login email does not exist keeps response time similar
 * to a real attempt, so attackers cannot discover which emails are registered.
 */
let dummyHash: Promise<string> | undefined;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(24).toString('base64url'));
  return dummyHash;
}
