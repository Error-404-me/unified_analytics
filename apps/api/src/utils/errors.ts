import type { ZodType } from 'zod';
import { z } from 'zod';

/**
 * An error that is safe to show to API clients. Anything that is NOT an
 * AppError is treated as an unexpected bug and returned as a generic 500.
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError(400, 'BAD_REQUEST', message, details);
export const unauthorized = (message = 'Authentication required.', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);
export const forbidden = (message = 'Forbidden.', code = 'FORBIDDEN') =>
  new AppError(403, code, message);
export const notFound = (message = 'Not found.') => new AppError(404, 'NOT_FOUND', message);
export const conflict = (message: string, code = 'CONFLICT') =>
  new AppError(409, code, message);

/**
 * Validates untrusted input (body, params, query) against a Zod schema.
 * On failure throws a 400 listing WHICH fields are wrong, never their values.
 */
export function parseInput<T extends ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'The request is invalid.',
      result.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(body)',
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** True for PostgreSQL unique-violation errors (SQLSTATE 23505), optionally for one constraint. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = findPgError(error);
  return !!e && e.code === '23505' && (!constraint || e.constraint === constraint);
}

/** Drizzle wraps driver errors in `cause`; walk down to find the PostgreSQL error. */
function findPgError(error: unknown): { code?: string; constraint?: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (typeof current === 'object' && 'code' in current && typeof (current as { code: unknown }).code === 'string') {
      const candidate = current as { code: string; constraint?: string };
      if (/^[0-9A-Z]{5}$/.test(candidate.code)) return candidate;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
