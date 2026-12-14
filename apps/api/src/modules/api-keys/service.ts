import { and, count, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { projectApiKeys, projects, type Project, type ProjectApiKey } from '../../db/schema/index.js';
import { conflict, notFound } from '../../utils/errors.js';
import { generateApiKey, looksLikeApiKey, sha256Hex } from '../../utils/tokens.js';

export const MAX_ACTIVE_KEYS_PER_PROJECT = 10;

/** What the dashboard may see about a key. The hash and secret are never included. */
export interface ApiKeyView {
  id: string;
  projectId: string;
  name: string;
  prefix: string;
  status: 'active' | 'revoked' | 'expired';
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

export function toApiKeyView(key: ProjectApiKey, now = new Date()): ApiKeyView {
  const status = key.revokedAt ? 'revoked' : key.expiresAt && key.expiresAt <= now ? 'expired' : 'active';
  return {
    id: key.id,
    projectId: key.projectId,
    name: key.name,
    prefix: key.keyPrefix,
    status,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt,
  };
}

async function requireProject(db: Database, projectId: string): Promise<Project> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw notFound('Project not found.');
  return project;
}

/** Creates a key. The returned `secret` is the ONLY time the full key is available. */
export async function createApiKey(
  db: Database,
  projectId: string,
  input: { name: string; expiresAt?: Date | undefined },
): Promise<{ key: ApiKeyView; secret: string }> {
  const project = await requireProject(db, projectId);
  if (project.status === 'archived') {
    throw conflict('Archived projects cannot get new keys. Restore the project first.', 'PROJECT_ARCHIVED');
  }

  const now = new Date();
  const [active] = await db
    .select({ n: count() })
    .from(projectApiKeys)
    .where(
      and(
        eq(projectApiKeys.projectId, projectId),
        isNull(projectApiKeys.revokedAt),
        or(isNull(projectApiKeys.expiresAt), gt(projectApiKeys.expiresAt, now)),
      ),
    );
  if ((active?.n ?? 0) >= MAX_ACTIVE_KEYS_PER_PROJECT) {
    throw conflict(
      `A project can have at most ${MAX_ACTIVE_KEYS_PER_PROJECT} active keys. Revoke one first.`,
      'KEY_LIMIT_REACHED',
    );
  }

  const generated = generateApiKey();
  const [created] = await db
    .insert(projectApiKeys)
    .values({
      projectId,
      name: input.name,
      keyPrefix: generated.prefix,
      keyHash: generated.hash,
      expiresAt: input.expiresAt ?? null,
    })
    .returning();
  if (!created) throw new Error('Failed to create API key');
  return { key: toApiKeyView(created, now), secret: generated.secret };
}

export async function listApiKeys(db: Database, projectId: string): Promise<ApiKeyView[]> {
  await requireProject(db, projectId);
  const rows = await db
    .select()
    .from(projectApiKeys)
    .where(eq(projectApiKeys.projectId, projectId))
    .orderBy(sql`${projectApiKeys.createdAt} DESC`);
  const now = new Date();
  return rows.map((row) => toApiKeyView(row, now));
}

/**
 * Revokes a key. The key must belong to the project in the URL, so a key id
 * from another project is simply "not found". Revoking twice is harmless.
 */
export async function revokeApiKey(db: Database, projectId: string, keyId: string): Promise<ApiKeyView> {
  const [existing] = await db
    .select()
    .from(projectApiKeys)
    .where(and(eq(projectApiKeys.id, keyId), eq(projectApiKeys.projectId, projectId)))
    .limit(1);
  if (!existing) throw notFound('API key not found.');
  if (existing.revokedAt) return toApiKeyView(existing);

  const [revoked] = await db
    .update(projectApiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(projectApiKeys.id, keyId), eq(projectApiKeys.projectId, projectId)))
    .returning();
  if (!revoked) throw notFound('API key not found.');
  return toApiKeyView(revoked);
}

export interface TrackingContext {
  keyId: string;
  project: Project;
}

/**
 * Checks a tracking key presented by an SDK. Returns the project it belongs to,
 * or null for ANY failure (unknown, revoked, expired, project paused/archived),
 * so callers cannot learn why a key was rejected.
 *
 * A successful result authorizes writing events for `project` only.
 */
export async function verifyTrackingKey(db: Database, rawKey: string): Promise<TrackingContext | null> {
  if (!looksLikeApiKey(rawKey)) return null;

  const [row] = await db
    .select({ key: projectApiKeys, project: projects })
    .from(projectApiKeys)
    .innerJoin(projects, eq(projects.id, projectApiKeys.projectId))
    .where(eq(projectApiKeys.keyHash, sha256Hex(rawKey)))
    .limit(1);
  if (!row) return null;

  const now = new Date();
  if (row.key.revokedAt) return null;
  if (row.key.expiresAt && row.key.expiresAt <= now) return null;
  if (row.project.status !== 'active') return null;

  // Record usage at most once a minute per key to avoid a write on every event.
  await db
    .update(projectApiKeys)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(projectApiKeys.id, row.key.id),
        or(isNull(projectApiKeys.lastUsedAt), sql`${projectApiKeys.lastUsedAt} < now() - interval '1 minute'`),
      ),
    );

  return { keyId: row.key.id, project: row.project };
}
