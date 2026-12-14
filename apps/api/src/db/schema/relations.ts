import { relations } from 'drizzle-orm';
import { projectApiKeys } from './api-keys.js';
import { events } from './events.js';
import { projects } from './projects.js';
import { sessions } from './sessions.js';
import { users } from './users.js';
import { visitors } from './visitors.js';

/**
 * Drizzle "relations" power the relational query API (db.query.*). They are
 * application-level metadata only; the real integrity rules are the foreign
 * keys declared on the tables themselves.
 */
export const usersRelations = relations(users, ({ many }) => ({
  projects: many(projects),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  createdBy: one(users, { fields: [projects.createdBy], references: [users.id] }),
  apiKeys: many(projectApiKeys),
  visitors: many(visitors),
  sessions: many(sessions),
  events: many(events),
}));

export const projectApiKeysRelations = relations(projectApiKeys, ({ one }) => ({
  project: one(projects, { fields: [projectApiKeys.projectId], references: [projects.id] }),
}));

export const visitorsRelations = relations(visitors, ({ one, many }) => ({
  project: one(projects, { fields: [visitors.projectId], references: [projects.id] }),
  sessions: many(sessions),
}));

export const sessionsRelations = relations(sessions, ({ one, many }) => ({
  project: one(projects, { fields: [sessions.projectId], references: [projects.id] }),
  visitor: one(visitors, {
    fields: [sessions.projectId, sessions.visitorId],
    references: [visitors.projectId, visitors.id],
  }),
  events: many(events),
}));

export const eventsRelations = relations(events, ({ one }) => ({
  project: one(projects, { fields: [events.projectId], references: [projects.id] }),
  session: one(sessions, {
    fields: [events.projectId, events.visitorId, events.sessionId],
    references: [sessions.projectId, sessions.visitorId, sessions.id],
  }),
}));
