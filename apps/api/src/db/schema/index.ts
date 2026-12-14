// Single entry point for the whole schema. drizzle-kit reads this file.
export * from './enums.js';
export * from './users.js';
export * from './refresh-tokens.js';
export * from './projects.js';
export * from './api-keys.js';
export * from './visitors.js';
export * from './sessions.js';
export * from './events.js';
export * from './relations.js';

/** Tables the application expects to exist after migrations (used by health checks). */
export const EXPECTED_TABLES = [
  'users',
  'refresh_tokens',
  'projects',
  'project_api_keys',
  'visitors',
  'sessions',
  'events',
] as const;
