import type { Request } from 'express';
import { verifyAccessToken } from './jwt';

/**
 * Who a request is signed in as, from its Bearer token alone (signature and expiry checked, no
 * database). For things that run before `authenticate` — rate-limit keys and the device record —
 * never for deciding what someone may do (authenticate also checks the account and the session).
 * Verified once per request.
 */
const seen = new WeakMap<Request, string | null>();

export const bearerUserId = (req: Request): string | null => {
  const cached = seen.get(req);
  if (cached !== undefined) return cached;
  let id: string | null = null;
  const header = req.headers?.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    try {
      id = verifyAccessToken(header.slice(7)).user_id || null;
    } catch {
      id = null; // expired or forged: treated as signed out
    }
  }
  seen.set(req, id);
  return id;
};

/**
 * Rate-limit key: the signed-in account, else the network address. Many people share one mobile
 * network address (carrier NAT), so counting signed-in people by address would make strangers
 * use up each other's limits.
 */
export const rateLimitKey = (req: Request): string => {
  const userId = bearerUserId(req);
  return userId ? `user:${userId}` : req.ip || req.socket?.remoteAddress || 'unknown';
};
