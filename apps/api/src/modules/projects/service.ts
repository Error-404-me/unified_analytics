import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { projects, type Project } from '../../db/schema/index.js';
import { badRequest, conflict, isUniqueViolation, notFound } from '../../utils/errors.js';

type ProjectStatus = Project['status'];

export interface CreateProjectInput {
  name: string;
  slug?: string | undefined;
  platform: Project['platform'];
  allowedOrigins: string[];
  sessionTimeoutMinutes?: number | undefined;
  activeWindowSeconds?: number | undefined;
}

export interface UpdateProjectInput {
  name?: string;
  status?: 'active' | 'paused';
  allowedOrigins?: string[];
  sessionTimeoutMinutes?: number;
  activeWindowSeconds?: number;
}

const SLUG_CONSTRAINT = 'projects_slug_uq';

/** "My Portfolio Site!" becomes "my-portfolio-site". */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return slug.length >= 2 ? slug : 'project';
}

export async function createProject(
  db: Database,
  userId: string,
  input: CreateProjectInput,
): Promise<Project> {
  const explicitSlug = input.slug;
  const baseSlug = explicitSlug ?? slugify(input.name);
  // An explicit slug that is taken is the caller's problem (409).
  // A generated slug that is taken gets a short random suffix.
  const attempts = explicitSlug ? 1 : 4;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const slug = attempt === 0 ? baseSlug : `${baseSlug.slice(0, 56)}-${randomBytes(2).toString('hex')}`;
    try {
      const [created] = await db
        .insert(projects)
        .values({
          name: input.name,
          slug,
          platform: input.platform,
          allowedOrigins: input.allowedOrigins,
          createdBy: userId,
          ...(input.sessionTimeoutMinutes !== undefined && { sessionTimeoutMinutes: input.sessionTimeoutMinutes }),
          ...(input.activeWindowSeconds !== undefined && { activeWindowSeconds: input.activeWindowSeconds }),
        })
        .returning();
      if (created) return created;
    } catch (error) {
      if (!isUniqueViolation(error, SLUG_CONSTRAINT)) throw error;
    }
  }
  throw conflict(`The slug "${baseSlug}" is already in use.`, 'SLUG_TAKEN');
}

/** `undefined` lists active and paused projects (the everyday view). */
export async function listProjects(db: Database, status?: ProjectStatus | 'all'): Promise<Project[]> {
  const where =
    status === 'all'
      ? undefined
      : status
        ? eq(projects.status, status)
        : inArray(projects.status, ['active', 'paused']);
  return db.select().from(projects).where(where).orderBy(desc(projects.createdAt));
}

export async function getProject(db: Database, id: string): Promise<Project> {
  const [project] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
  if (!project) throw notFound('Project not found.');
  return project;
}

export async function updateProject(
  db: Database,
  id: string,
  input: UpdateProjectInput,
): Promise<Project> {
  const current = await getProject(db, id);

  if (current.status === 'archived' && input.status !== 'active') {
    throw conflict('This project is archived. Restore it with {"status":"active"} first.', 'PROJECT_ARCHIVED');
  }
  if (input.allowedOrigins && input.allowedOrigins.length > 0 && current.platform !== 'website') {
    throw badRequest('Only website projects can have allowed origins.');
  }

  const [updated] = await db
    .update(projects)
    .set({
      ...input,
      updatedAt: new Date(),
      ...(input.status === 'active' && current.status === 'archived' && { archivedAt: null }),
    })
    .where(eq(projects.id, id))
    .returning();
  if (!updated) throw notFound('Project not found.');
  return updated;
}

/** Soft delete: stops tracking and hides the project, but keeps all its data. */
export async function archiveProject(db: Database, id: string): Promise<Project> {
  const [updated] = await db
    .update(projects)
    .set({ status: 'archived', archivedAt: new Date(), updatedAt: new Date() })
    .where(eq(projects.id, id))
    .returning();
  if (!updated) throw notFound('Project not found.');
  return updated;
}

/**
 * Irreversibly deletes a project and ALL its keys, visitors, sessions and
 * events (database cascade). Only archived projects can be deleted, and the
 * caller must retype the slug.
 */
export async function deleteProjectPermanently(
  db: Database,
  id: string,
  confirmSlug: string | undefined,
): Promise<void> {
  const project = await getProject(db, id);
  if (project.status !== 'archived') {
    throw conflict('Archive the project before deleting it permanently.', 'NOT_ARCHIVED');
  }
  if (confirmSlug !== project.slug) {
    throw badRequest('confirmSlug must exactly match the project slug.', [
      { path: 'confirmSlug', message: 'Does not match the project slug.' },
    ]);
  }
  await db.delete(projects).where(and(eq(projects.id, id), eq(projects.status, 'archived')));
}
