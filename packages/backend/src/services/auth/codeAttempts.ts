import { timingSafeEqual } from 'crypto';
import prisma from '../../config/prisma';

/**
 * Failed-attempt limit on every 6-digit code (ROADMAP #21).
 *
 * Every typed code is checked against a user_verifications row. Each guess is counted on that row
 * BEFORE the code is compared, in one statement, so ten guesses sent at once still get at most five
 * comparisons. The fifth wrong guess kills the code: the next guess is refused even when it's right.
 * Sending a new code (resend) resets the count; signing in again makes a new challenge row.
 *
 * Always call this with the base client, never inside an interactive transaction that a wrong code
 * would roll back (that would undo the count).
 */

export const MAX_CODE_ATTEMPTS = 5;

export const TOO_MANY_CODES = 'Too many wrong codes. Request a new one.';
export const TOO_MANY_SIGN_IN_CODES = 'Too many wrong codes. Sign in again.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CodeAttempt = {
  /** The row's code as it is now (null for an authenticator-app challenge). */
  code: string | null;
  /** Guesses counted so far, this one included (1–5). */
  attempts: number;
  /** This was the last guess the row allows. */
  last: boolean;
};

/**
 * Count one guess on a verification row. Null when the row has no guesses left (or doesn't exist):
 * the caller refuses without comparing anything.
 */
export const claimCodeAttempt = async (verificationId: string): Promise<CodeAttempt | null> => {
  if (!UUID.test(verificationId)) return null;
  const rows = await prisma.$queryRaw<Array<{ verification_code: string | null; attempts: number }>>`
    UPDATE user_verifications
       SET attempts = attempts + 1
     WHERE id = ${verificationId}::uuid
       AND attempts < ${MAX_CODE_ATTEMPTS}
    RETURNING verification_code, attempts
  `;
  const row = rows[0];
  if (!row) return null;
  const attempts = Number(row.attempts);
  return { code: row.verification_code, attempts, last: attempts >= MAX_CODE_ATTEMPTS };
};

/** Constant-time compare of a typed code with the stored one (null never matches). */
export const sameCode = (stored: string | null | undefined, given: string | null | undefined) => {
  if (!stored || typeof given !== 'string') return false;
  const a = Buffer.from(stored);
  const b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
};

export class TooManyCodeAttemptsError extends Error {
  readonly code = 'TOO_MANY_ATTEMPTS';
}

/**
 * Count the guess, then compare it with the row's code. True when it matches. False when it doesn't
 * and guesses are left. Throws TooManyCodeAttemptsError when the row is out of guesses, including on
 * the fifth wrong guess itself.
 */
export const checkRowCode = async (
  verificationId: string,
  given: string,
  tooMany: string = TOO_MANY_CODES
): Promise<boolean> => {
  const attempt = await claimCodeAttempt(verificationId);
  if (!attempt) throw new TooManyCodeAttemptsError(tooMany);
  if (sameCode(attempt.code, given)) return true;
  if (attempt.last) throw new TooManyCodeAttemptsError(tooMany);
  return false;
};
