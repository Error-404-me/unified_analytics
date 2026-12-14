import { randomUUID } from 'node:crypto';
import { and, count, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { refreshTokens, users, type User } from '../../db/schema/index.js';
import { conflict, unauthorized } from '../../utils/errors.js';
import { getDummyHash, hashPassword, needsRehash, verifyPassword } from '../../utils/password.js';
import { randomToken, sha256Hex } from '../../utils/tokens.js';

/** A token rotated this recently and presented again is treated as a harmless race (e.g. double-click). */
const REUSE_GRACE_MS = 10_000;
/** Lock id used so that two simultaneous "create first admin" requests cannot both succeed. */
const INIT_LOCK_ID = 727_001;

export interface PublicUser {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: Date;
  lastLoginAt: Date | null;
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

export interface IssuedRefreshToken {
  token: string;
  expiresAt: Date;
}

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000);

type Executor = Pick<Database, 'insert'>;

async function insertRefreshToken(
  executor: Executor,
  userId: string,
  familyId: string,
  ttlDays: number,
): Promise<IssuedRefreshToken> {
  const token = randomToken();
  const expiresAt = daysFromNow(ttlDays);
  await executor.insert(refreshTokens).values({
    userId,
    familyId,
    tokenHash: sha256Hex(token),
    expiresAt,
  });
  return { token, expiresAt };
}

/** Creates the first (and only the first) dashboard administrator. */
export async function initializeAdmin(
  db: Database,
  input: { email: string; password: string; displayName?: string },
): Promise<User> {
  // Hash BEFORE opening the transaction: hashing is slow and must not hold the lock.
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${INIT_LOCK_ID})`);
    const [row] = await tx.select({ n: count() }).from(users);
    if ((row?.n ?? 0) > 0) {
      throw conflict('The dashboard administrator already exists.', 'ALREADY_INITIALIZED');
    }
    const [created] = await tx
      .insert(users)
      .values({ email: input.email, passwordHash, displayName: input.displayName ?? null })
      .returning();
    if (!created) throw new Error('Failed to create administrator');
    return created;
  });
}

async function findUserByEmail(db: Database, email: string): Promise<User | undefined> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(sql`lower(${users.email})`, email.toLowerCase()))
    .limit(1);
  return user;
}

export async function getUserById(db: Database, id: string): Promise<User | undefined> {
  const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return user;
}

export async function login(
  db: Database,
  ttlDays: number,
  input: { email: string; password: string },
): Promise<{ user: User; refresh: IssuedRefreshToken }> {
  const user = await findUserByEmail(db, input.email);
  // Always run one Argon2 verification, even for unknown emails (timing equalization).
  const passwordOk = await verifyPassword(input.password, user?.passwordHash ?? (await getDummyHash()));
  if (!user || !passwordOk) {
    throw unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  if (needsRehash(user.passwordHash)) {
    await db
      .update(users)
      .set({ passwordHash: await hashPassword(input.password), updatedAt: new Date() })
      .where(eq(users.id, user.id));
  }
  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));

  // Housekeeping: drop refresh tokens that expired more than a week ago.
  await db.delete(refreshTokens).where(lt(refreshTokens.expiresAt, new Date(Date.now() - 7 * 86_400_000)));

  const refresh = await insertRefreshToken(db, user.id, randomUUID(), ttlDays);
  return { user, refresh };
}

type RotateOutcome =
  | { kind: 'ok'; userId: string; refresh: IssuedRefreshToken }
  | { kind: 'invalid' }
  | { kind: 'race' }
  | { kind: 'reused' };

/**
 * Exchanges a valid refresh token for a new one (rotation). Presenting an
 * already-rotated token revokes the whole login (token family), because that
 * can mean the token was stolen and both parties are using it.
 */
export async function rotateRefreshToken(
  db: Database,
  ttlDays: number,
  presentedToken: string,
): Promise<{ userId: string; refresh: IssuedRefreshToken }> {
  const tokenHash = sha256Hex(presentedToken);

  // The revocation on reuse must be COMMITTED, so we return an outcome and
  // throw afterwards (throwing inside the transaction would roll it back).
  const outcome = await db.transaction(async (tx): Promise<RotateOutcome> => {
    const [row] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .for('update')
      .limit(1);
    if (!row) return { kind: 'invalid' };

    const now = new Date();
    if (row.revokedAt) {
      if (now.getTime() - row.revokedAt.getTime() <= REUSE_GRACE_MS) return { kind: 'race' };
      await tx
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
      return { kind: 'reused' };
    }
    if (row.expiresAt <= now) return { kind: 'invalid' };

    await tx.update(refreshTokens).set({ revokedAt: now }).where(eq(refreshTokens.id, row.id));
    const refresh = await insertRefreshToken(tx, row.userId, row.familyId, ttlDays);
    return { kind: 'ok', userId: row.userId, refresh };
  });

  switch (outcome.kind) {
    case 'ok':
      return { userId: outcome.userId, refresh: outcome.refresh };
    case 'race':
      throw unauthorized('That refresh token was just used. Retry with the newest cookie.', 'REFRESH_IN_PROGRESS');
    case 'reused':
      throw unauthorized('Refresh token reuse detected. Please log in again.', 'REFRESH_TOKEN_REUSED');
    default:
      throw unauthorized('Invalid or expired refresh token.', 'INVALID_REFRESH_TOKEN');
  }
}

/** Ends a login by revoking every token in the presented token's family. Silent if unknown. */
export async function revokeRefreshFamily(db: Database, presentedToken: string): Promise<void> {
  const [row] = await db
    .select({ familyId: refreshTokens.familyId })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, sha256Hex(presentedToken)))
    .limit(1);
  if (!row) return;
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.familyId, row.familyId), isNull(refreshTokens.revokedAt)));
}
