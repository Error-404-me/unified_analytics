import type { FastifyRequest } from 'fastify';
import { forbidden } from '../utils/errors.js';

/**
 * CSRF defense for routes that rely on a cookie (refresh, logout).
 *
 * Browsers always attach an `Origin` header to cross-site POST requests. If one
 * is present it must be one of our configured dashboard origins. Requests with
 * no Origin come from non-browser clients (curl, scripts), which are not
 * subject to CSRF. This is in addition to the cookie's SameSite=Strict flag.
 */
export function requireTrustedOrigin(allowedOrigins: readonly string[]) {
  return async function trustedOrigin(request: FastifyRequest): Promise<void> {
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.includes(origin)) {
      throw forbidden('This origin is not allowed.', 'ORIGIN_NOT_ALLOWED');
    }
  };
}
