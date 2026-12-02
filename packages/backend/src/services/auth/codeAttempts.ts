import { timingSafeEqual } from 'crypto';
import prisma from '../../config/prisma';
import { type CodeOwner, type CodePurpose, takeCodeGuess } from './accountLimits';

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
 *
 * Each guess also counts against the account's hourly budget for that kind of code
 * (accountLimits.ts), so asking for new code after new code doesn't buy unlimited guesses.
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

/** Password reset for an email with no account: a stand-in row, target "password_reset|<email>". */
export const RESET_STAND_IN_PREFIX = 'password_reset|';
/** Legacy phone sign-up code for an account that doesn't exist or is already verified: "otp_stand_in|<what was typed>". */
export const OTP_STAND_IN_PREFIX = 'otp_stand_in|';

type ClaimedRow = {
  id: string;
  user_id: string | null;
  target: string | null;
  verification_type: string | null;
};

/**
 * Which budget a row's guesses come out of: the purpose (from its target) and whose it is. Rows with
 * no account yet (sign-up, a password reset or phone code for an unknown address) use the address,
 * so they're limited exactly like a real account's.
 */
export const codeOwnerOf = (row: ClaimedRow): { purpose: CodePurpose; owner: CodeOwner } => {
  const t = row.target ?? '';
  const purpose: CodePurpose =
    t === 'password_reset' || t.startsWith(RESET_STAND_IN_PREFIX)
      ? 'reset'
      : t === 'login' || t.startsWith('login|')
        ? 'signin'
        : t.startsWith('reauth|')
          ? 'reauth'
          : t.startsWith('change:')
            ? 'contact'
            : t === 'two_factor_app_setup' || t.startsWith('two_factor_setup|')
              ? 'setup'
              : t.startsWith(OTP_STAND_IN_PREFIX) || (!t && row.verification_type === 'phone')
                ? 'otp'
                : !row.user_id && t.includes('@')
                  ? 'signup'
                  : 'other';
  if (row.user_id) return { purpose, owner: { userId: row.user_id } };
  if (t.startsWith(RESET_STAND_IN_PREFIX)) return { purpose, owner: { email: t.slice(RESET_STAND_IN_PREFIX.length) } };
  if (t.startsWith(OTP_STAND_IN_PREFIX)) {
    const typed = t.slice(OTP_STAND_IN_PREFIX.length);
    return { purpose, owner: typed.includes('@') ? { email: typed } : { phone: typed } };
  }
  if (t.includes('@')) return { purpose, owner: { email: t } };
  return { purpose, owner: { phone: `row:${row.id}` } };
};

/**
 * Count one guess on a verification row. Null when the row has no guesses left (or doesn't exist):
 * the caller refuses without comparing anything. Throws AccountLimitError when the account has used
 * up its hourly guesses for this kind of code.
 */
export const claimCodeAttempt = async (verificationId: string): Promise<CodeAttempt | null> => {
  if (!UUID.test(verificationId)) return null;
  const rows = await prisma.$queryRaw<
    Array<{ verification_code: string | null; attempts: number; user_id: string | null; target: string | null; verification_type: string | null }>
  >`
    UPDATE user_verifications
       SET attempts = attempts + 1
     WHERE id = ${verificationId}::uuid
       AND attempts < ${MAX_CODE_ATTEMPTS}
    RETURNING verification_code, attempts, user_id, target, verification_type
  `;
  const row = rows[0];
  if (!row) return null;
  const { purpose, owner } = codeOwnerOf({
    id: verificationId,
    user_id: row.user_id ?? null,
    target: row.target ?? null,
    verification_type: row.verification_type ?? null,
  });
  await takeCodeGuess(purpose, owner);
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
