import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Parses "true"/"false" strings from environment variables into booleans.
 * (z.coerce.boolean() is a trap: the string "false" would become true.)
 */
const booleanFromString = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  DATABASE_URL: z
    .string()
    .regex(
      /^postgres(ql)?:\/\//,
      'must start with postgresql:// (format: postgresql://USER:PASSWORD@HOST:PORT/DATABASE)',
    ),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_SSL: booleanFromString.default(false),

  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    ),
  TRUST_PROXY: booleanFromString.default(false),

  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100),
  RATE_LIMIT_WINDOW: z.string().min(1).default('1 minute'),
  BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).default(102_400),

  // --- Authentication (Phase 2) ---
  /** Signs short-lived access tokens. Generate a long random value; never reuse it elsewhere. */
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters (use a long random value)'),
  /** One-time secret required to create the first administrator account. */
  ADMIN_INIT_TOKEN: z.string().min(16, 'must be at least 16 characters (use a random value)'),
  /** Stricter per-IP limit (per RATE_LIMIT_WINDOW) for init/login/refresh to slow password guessing. */
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  /** Per-IP limit (per RATE_LIMIT_WINDOW) for POST /v1/collect. Busy sites may raise it. */
  COLLECT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  /** Most simultaneous dashboard WebSocket connections (GET /realtime). */
  REALTIME_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(10_000).default(50),
  /** How often "active visitors" is recomputed for projects someone is watching. */
  REALTIME_ACTIVE_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(5000),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validates environment variables and returns a typed config object.
 * Throws a readable error (never echoing secret values) if validation fails.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new Error(
      `Invalid environment configuration:\n${z.prettifyError(result.error)}\n` +
        'Check apps/api/.env against apps/api/.env.example.',
    );
  }
  return result.data;
}

/** Loads apps/api/.env (if present) and validates process.env. */
export function loadEnv(): Env {
  dotenv.config({ quiet: true });
  return parseEnv(process.env);
}
