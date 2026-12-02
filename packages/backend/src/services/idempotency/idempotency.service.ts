import { createHash, randomUUID } from 'crypto';
import prisma from '../../config/prisma';

/**
 * Idempotency keys for money POSTs (ROADMAP #25, DECISIONS › Money).
 *
 * The app sends `Idempotency-Key: <uuid>` once per action and the same key again when it retries
 * (timeout, flaky network, double tap). The first request claims the key — a unique row per
 * user + key in Postgres, committed before the money transaction starts — so a second request with
 * the same key can never run the action again, even at the same moment or on another instance.
 * When the first request answers, its status and JSON body are stored; a retry gets them back.
 *
 * Rows live 24 h (IDEMPOTENCY_TTL_MS) and are then deleted by the job tick. A claim whose request
 * never answered (the process died mid-request) stays "in progress" until then: retries with that
 * key get 409 rather than risk paying twice. The app makes a new key for the next action.
 */

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** The endpoint a key was first used on. Stored with it: the same key on another endpoint is refused. */
export type IdempotencyScope =
  | 'wallet.fund'
  | 'wallet.withdraw'
  | 'order.pay.wallet'
  | 'order.pay.checkout'
  | 'order.pay.transfer'
  | 'order.pay.ussd'
  | 'order.pay.card'
  | 'fee.missed_payment'
  | 'bid.place'
  | 'bid.buy_now';

export type IdempotencyClaim =
  /** New key: run the request, then call completeKey with its answer. */
  | { kind: 'claimed'; id: string }
  /** Seen and answered: send this back, do nothing else. */
  | { kind: 'replay'; status: number; body: string }
  /** Seen, still running (or it never answered): 409. */
  | { kind: 'in_progress' }
  /** Seen with a different request (body, path or endpoint): 422. */
  | { kind: 'mismatch' };

/** Object keys sorted at every level, so the same body always hashes the same. */
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map(k => [k, canonical(obj[k])])
    );
  }
  return value;
};

/** What makes two requests "the same": method, path (with its ids) and body. */
export const requestHash = (method: string, path: string, body: unknown): string =>
  createHash('sha256')
    .update(`${method.toUpperCase()} ${path}\n${JSON.stringify(canonical(body ?? {})) ?? ''}`)
    .digest('hex');

/**
 * Claim a key for this user, or say what happened to it before.
 * The insert is ON CONFLICT DO NOTHING on (user_id, key): of two requests racing with one key,
 * exactly one gets 'claimed'.
 */
export const claimKey = async (input: {
  userId: string;
  key: string;
  scope: IdempotencyScope;
  requestHash: string;
}): Promise<IdempotencyClaim> => {
  const { userId, key, scope } = input;
  // Twice at most: once more after clearing an expired row (or one removed between our reads).
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = new Date();
    const id = randomUUID();
    // One statement, committed on its own (no BEGIN/COMMIT round trips around it). Times are
    // written as UTC wall-clock whatever the session's zone, like Prisma writes them.
    const count = await prisma.$executeRaw`
      INSERT INTO idempotency_keys (id, user_id, key, scope, request_hash, status, created_at, expires_at)
      VALUES (
        ${id}::uuid, ${userId}::uuid, ${key}, ${scope}, ${input.requestHash}, 'in_progress',
        (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
        (${new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString()}::timestamptz AT TIME ZONE 'UTC')
      )
      ON CONFLICT (user_id, key) DO NOTHING`;
    if (count === 1) return { kind: 'claimed', id };

    const seen = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!seen) continue;
    if (seen.expiresAt <= now) {
      // Past its 24 h the key is forgotten: using it again starts a new request.
      await prisma.idempotencyKey.deleteMany({ where: { id: seen.id, expiresAt: { lte: now } } });
      continue;
    }
    if (seen.scope !== scope || seen.requestHash !== input.requestHash) return { kind: 'mismatch' };
    if (seen.status !== 'completed' || seen.responseStatus == null || seen.responseBody == null) {
      return { kind: 'in_progress' };
    }
    return { kind: 'replay', status: seen.responseStatus, body: seen.responseBody };
  }
  return { kind: 'in_progress' };
};

/** Store the answer the first request gave (any status), so retries get exactly the same. */
export const completeKey = async (id: string, status: number, body: string): Promise<void> => {
  await prisma.$executeRaw`
    UPDATE idempotency_keys
    SET status = 'completed', response_status = ${status}, response_body = ${body},
        completed_at = (${new Date().toISOString()}::timestamptz AT TIME ZONE 'UTC')
    WHERE id = ${id}::uuid AND status = 'in_progress'`;
};

/** Delete keys past their 24 h (job tick). Returns how many went. */
export const deleteExpiredKeys = async (): Promise<number> => {
  const { count } = await prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  return count;
};
