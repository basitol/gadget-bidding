import prisma from '../../config/prisma';
import logger from '../../utils/logger';

/**
 * Per-account limits on sign-in checks (auth_limits table). The per-network limiters
 * (security.middleware.ts) stop one IP; these stop many IPs working on one account.
 *
 *   Wrong passwords at "Confirm it's you": 5 in 15 minutes locks it for 15 minutes.
 *   Code guesses: 30 an hour per account and purpose, across every new code (each code also keeps
 *     its own 5, codeAttempts.ts). Every guess counts, right or wrong; normal use is a few an hour.
 *   Codes sent: 10 an hour per account and purpose.
 *
 * Purposes are kept apart (password reset, sign-up, sign-in, "Confirm it's you"…) so someone who
 * can only reach the public flows (password reset, sign-up) can't use them up for the real person's
 * sign-in. Unknown emails get the same limits under their own key, so a refusal never says whether
 * an account exists.
 *
 * Each hit is one statement (INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING), so parallel
 * requests can't get past the limit: Postgres re-checks the WHERE after the row lock. Call it with
 * the base client, never inside a transaction a failure would roll back.
 */

export type Limit = {
  /** Hits allowed in the window. */
  max: number;
  windowSeconds: number;
  /** Once the last allowed hit lands, the key stays shut this long from then (else to the window's end). */
  lockSeconds?: number;
};

export const REAUTH_PASSWORD_LIMIT: Limit = { max: 5, windowSeconds: 15 * 60, lockSeconds: 15 * 60 };
export const CODE_GUESS_LIMIT: Limit = { max: 30, windowSeconds: 60 * 60 };
export const CODE_SEND_LIMIT: Limit = { max: 10, windowSeconds: 60 * 60 };

export const TOO_MANY_PASSWORDS = 'Too many wrong passwords. Wait 15 minutes, then try again.';
export const TOO_MANY_ACCOUNT_GUESSES = 'Too many wrong codes for this account. Wait an hour, then try again.';
export const TOO_MANY_ACCOUNT_SENDS = 'Too many codes sent to this account. Wait an hour, then ask for a new one.';

/** What a code is for: each purpose has its own budget. */
export type CodePurpose = 'signin' | 'reauth' | 'reset' | 'signup' | 'otp' | 'contact' | 'setup' | 'other';

export class AccountLimitError extends Error {
  readonly code = 'TOO_MANY_ATTEMPTS';
}

export type Take = { ok: true; hits: number; last: boolean } | { ok: false; until: Date | null };

const keyOf = (key: string) => key.slice(0, 300);

/**
 * Count one hit on a key. ok:false when it has none left (nothing is counted). `last` is true on
 * the hit that used up the window.
 */
export const takeHit = async (rawKey: string, limit: Limit): Promise<Take> => {
  const key = keyOf(rawKey);
  const lock = limit.lockSeconds ?? 0;
  const rows = await prisma.$queryRaw<Array<{ hits: number; window_ends_at: Date }>>`
    INSERT INTO auth_limits AS l (key, hits, window_ends_at)
    VALUES (${key}, 1, now() + ${limit.windowSeconds}::int * interval '1 second')
    ON CONFLICT (key) DO UPDATE SET
      hits = CASE WHEN l.window_ends_at <= now() THEN 1 ELSE l.hits + 1 END,
      window_ends_at = CASE
        WHEN l.window_ends_at <= now() THEN now() + ${limit.windowSeconds}::int * interval '1 second'
        WHEN l.hits + 1 >= ${limit.max}::int AND ${lock}::int > 0 THEN now() + ${lock}::int * interval '1 second'
        ELSE l.window_ends_at
      END
    WHERE l.window_ends_at <= now() OR l.hits < ${limit.max}::int
    RETURNING hits, window_ends_at
  `;
  sweepNowAndThen();
  const row = rows[0];
  if (!row) {
    const held = await prisma.authLimit.findUnique({ where: { key }, select: { windowEndsAt: true } });
    return { ok: false, until: held?.windowEndsAt ?? null };
  }
  const hits = Number(row.hits);
  return { ok: true, hits, last: hits >= limit.max };
};

/** Start the key afresh (a right password clears the wrong ones before it). */
export const clearHits = async (rawKey: string) => {
  await prisma.authLimit.deleteMany({ where: { key: keyOf(rawKey) } });
};

/* ---------------- The keys ---------------- */

export const reauthPasswordKey = (userId: string) => `reauth_pw:${userId}`;

/** Who the codes are for: an account id, or (before there is one) the email or number typed. */
export type CodeOwner = { userId: string } | { email: string } | { phone: string };

const ownerPart = (owner: CodeOwner) =>
  'userId' in owner ? `user:${owner.userId}` : 'email' in owner ? `email:${owner.email.trim().toLowerCase()}` : `phone:${owner.phone.trim()}`;

export const guessKey = (purpose: CodePurpose, owner: CodeOwner) => `guess:${purpose}:${ownerPart(owner)}`;
export const sendKey = (purpose: CodePurpose, owner: CodeOwner) => `send:${purpose}:${ownerPart(owner)}`;

/**
 * Before a code is sent (or a new one made): refused once 10 went to this account for this purpose
 * in the last hour.
 */
export const takeCodeSend = async (purpose: CodePurpose, owner: CodeOwner) => {
  const take = await takeHit(sendKey(purpose, owner), CODE_SEND_LIMIT);
  if (!take.ok) throw new AccountLimitError(TOO_MANY_ACCOUNT_SENDS);
};

/** Before a code is compared: refused once 30 guesses were made on this account's codes in the hour. */
export const takeCodeGuess = async (purpose: CodePurpose, owner: CodeOwner) => {
  const take = await takeHit(guessKey(purpose, owner), CODE_GUESS_LIMIT);
  if (!take.ok) throw new AccountLimitError(TOO_MANY_ACCOUNT_GUESSES);
};

/* ---------------- Clearing out ---------------- */

const SWEEP_EVERY_MS = 60 * 60 * 1000;
let lastSweep = Date.now();

/** Rows past their window are dead weight: cleared at most once an hour, never waited on. */
const sweepNowAndThen = () => {
  if (Date.now() - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = Date.now();
  prisma.authLimit
    .deleteMany({ where: { windowEndsAt: { lt: new Date() } } })
    .then(r => {
      if (r.count) logger.info(`Cleared ${r.count} finished sign-in limits`);
    })
    .catch(err => logger.warn('Clearing sign-in limits failed:', err));
};
