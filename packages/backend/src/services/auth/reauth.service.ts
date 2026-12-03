import prisma from '../../config/prisma';
import config from '../../config';
import type { TwoFactorMethod } from '@gadget-bidding/shared';
import { comparePassword } from '../../utils/password';
import { generateOTP, getOTPExpiry, isOTPExpired } from '../../utils/otp';
import { sendOTPEmail } from '../notification/email.service';
import { sendOTPSMS } from '../notification/sms.service';
import logger from '../../utils/logger';
import { liveTwoFactorMethod, maskEmail, maskPhone } from './auth.service';
import { looksLikeBackupCode, useBackupCode } from './backupCodes';
import { readTotpStore, verifyTotp, writeTotpStore } from './totp';
import { TOO_MANY_CODES, TooManyCodeAttemptsError, claimCodeAttempt, sameCode } from './codeAttempts';
import {
  REAUTH_PASSWORD_LIMIT,
  TOO_MANY_PASSWORDS,
  clearHits,
  reauthPasswordKey,
  takeCodeSend,
  takeHit,
} from './accountLimits';

/**
 * "Confirm it's you" before a sensitive change (ROADMAP #22): changing the email or phone, turning
 * 2-step on or off or changing its method, new backup codes, resetting a team member's 2-step, and
 * deleting the account.
 *
 * POST /auth/reauth with the current password; when 2-step is on, a second call with its code
 * (emailed, texted, from the authenticator app, or a backup code). The answer is a reauth_token the
 * sensitive request carries. It works for REAUTH_MINUTES, only for this user on this signed-in session.
 *
 * Accounts linked to Google or Apple may not have a password they know (the account was made with a
 * random one): they can ask for a code emailed to the account email instead of the password. With
 * 2-step by app or text on, that code is asked for too; with 2-step by email the one emailed code
 * covers both (same inbox).
 *
 * Checks are user_verifications rows (type 'email': the DB only allows phone | email | kyc):
 *   target "reauth|<session id>|<steps left, comma-separated>"  while codes are still due
 *   target "reauth|<session id>|ok", is_verified                 the token (row id) once confirmed
 * Every code goes through the attempt limit (codeAttempts.ts): five wrong and the check is dead.
 */

export const REAUTH_MINUTES = 5;
export const REAUTH_UPDATE_APP = 'Update the app to change this.';
const CHECK_EXPIRED = 'This check has expired. Start again.';
const CONFIRM_AGAIN = 'Confirm it’s you again.';
const CODE_MISMATCH = "That code didn't match. Try again.";
const JUST_USED = 'That code was just used. Wait for a new one in your app and try again.';
const TOO_MANY_APP_CODES = 'Too many wrong codes. Start again.';

const PREFIX = 'reauth|';
const DONE = 'ok';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 'password_email': the emailed code that stands in for the password. The rest are 2-step methods. */
type Step = 'password_email' | TwoFactorMethod;

export class ReauthError extends Error {
  constructor(
    message: string,
    public code: 'REAUTH_REQUIRED' | 'REAUTH_EXPIRED' | 'REAUTH_FAILED' | 'REAUTH_LOCKED' = 'REAUTH_FAILED'
  ) {
    super(message);
  }
}

/** What the sensitive request carries: the token, and the session it was made on. */
export type ReauthProof = { token?: unknown; sid?: string };

const sessionKey = (sid?: string) => (sid && /^[0-9a-f-]{36}$/i.test(sid) ? sid : '-');
const targetFor = (sid: string, steps: Step[] | typeof DONE) =>
  `${PREFIX}${sid}|${steps === DONE ? DONE : steps.join(',')}`;
const stepsOf = (target: string) => target.split('|')[2]?.split(',').filter(Boolean) as Step[];
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);
const sendsCode = (step: Step) => step === 'password_email' || step === 'email' || step === 'sms';

const loadUser = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorMethod: true,
      totpSecret: true,
      twoFactorPhone: true,
      deletedAt: true,
      _count: { select: { socialAccounts: true } },
    },
  });
  if (!user || user.deletedAt) throw new ReauthError('Account not found');
  return user;
};
type ReauthUser = Awaited<ReturnType<typeof loadUser>>;

/** The 2-step method a code is asked for, or null when it's off. */
const twoStepOf = (user: ReauthUser): TwoFactorMethod | null => {
  try {
    return liveTwoFactorMethod(user);
  } catch (error: any) {
    throw new ReauthError(error?.message || "We couldn't check your 2-step sign-in. Contact support.");
  }
};

/** May confirm with an emailed code instead of the password: linked to Google or Apple, with an email. */
const mayUseEmailCode = (user: ReauthUser) => !!user.email && user._count.socialAccounts > 0;

const send = (user: ReauthUser, step: Step, code: string | null) => {
  if (!code) return;
  if (step === 'sms') {
    sendOTPSMS(user.twoFactorPhone!, code).catch(err => logger.error('Failed to text confirm-it’s-you code:', err));
  } else {
    sendOTPEmail(user.email!, code, 'confirm').catch(err => logger.error('Failed to email confirm-it’s-you code:', err));
  }
  if (config.nodeEnv === 'development') logger.info(`[DEV] Confirm-it’s-you code for user ${user.id}: ${code}`);
};

const challenge = (reauthId: string, user: ReauthUser, step: Step) => ({
  code_required: true as const,
  reauth_id: reauthId,
  method: (step === 'password_email' ? 'email' : step) as TwoFactorMethod,
  ...(step === 'sms' ? { phone_hint: maskPhone(user.twoFactorPhone!) } : {}),
  ...(step === 'email' || step === 'password_email' ? { email_hint: maskEmail(user.email!) } : {}),
});

export type ReauthResult =
  | { reauth_token: string; expires_in: number }
  | ReturnType<typeof challenge>;

/** GET /auth/reauth: what the "Confirm it's you" sheet asks for. */
export const reauthOptions = async (userId: string) => {
  const user = await loadUser(userId);
  return {
    two_factor_method: twoStepOf(user),
    /** Offer "Email me a code instead" (accounts made with Google or Apple). */
    email_code: mayUseEmailCode(user),
    email_hint: user.email ? maskEmail(user.email) : null,
  };
};

/** The token row, once every step is done. */
const mint = async (userId: string, sid: string): Promise<ReauthResult> => {
  const v = await prisma.userVerification.create({
    data: {
      userId,
      verificationType: 'email',
      target: targetFor(sid, DONE),
      isVerified: true,
      expiresAt: minutesFromNow(REAUTH_MINUTES),
    },
  });
  return { reauth_token: v.id, expires_in: REAUTH_MINUTES * 60 };
};

/**
 * The password, with a per-account limit: 5 wrong in 15 minutes locks "Confirm it's you" for this
 * account for 15 minutes (whichever network or session the guesses come from). Each try is counted
 * before the compare, so parallel guesses can't get past it; the right password clears the count.
 */
export const checkPassword = async (userId: string, password: string, passwordHash: string) => {
  const key = reauthPasswordKey(userId);
  const take = await takeHit(key, REAUTH_PASSWORD_LIMIT);
  if (!take.ok) throw new ReauthError(TOO_MANY_PASSWORDS, 'REAUTH_LOCKED');
  if (await comparePassword(password, passwordHash)) {
    await clearHits(key);
    return;
  }
  throw new ReauthError(take.last ? TOO_MANY_PASSWORDS : 'That password didn’t match. Try again.', take.last ? 'REAUTH_LOCKED' : 'REAUTH_FAILED');
};

/** Step 1: the password (or "email me a code instead"). Also "Send a new code": it starts again. */
const begin = async (
  userId: string,
  sid: string,
  body: { password?: unknown; email_code?: unknown }
): Promise<ReauthResult> => {
  const user = await loadUser(userId);
  const method = twoStepOf(user);

  let steps: Step[];
  if (body.email_code === true) {
    if (!mayUseEmailCode(user)) throw new ReauthError('Enter your password to confirm it’s you.');
    steps = ['password_email', ...(method && method !== 'email' ? [method] : [])];
  } else {
    if (typeof body.password !== 'string' || !body.password) throw new ReauthError('Enter your password.');
    await checkPassword(userId, body.password, user.passwordHash);
    steps = method ? [method] : [];
  }

  // Only the newest unfinished check on this session counts; expired ones are cleared out too.
  await prisma.userVerification.deleteMany({
    where: {
      userId,
      OR: [
        { target: { startsWith: `${PREFIX}${sid}|` }, isVerified: false },
        { target: { startsWith: PREFIX }, expiresAt: { lt: new Date() } },
      ],
    },
  });
  if (!steps.length) return mint(userId, sid);

  if (sendsCode(steps[0])) await takeCodeSend('reauth', { userId });
  const code = sendsCode(steps[0]) ? generateOTP() : null;
  const v = await prisma.userVerification.create({
    data: {
      userId,
      verificationType: 'email',
      verificationCode: code,
      target: targetFor(sid, steps),
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });
  send(user, steps[0], code);
  return challenge(v.id, user, steps[0]);
};

/** Step 2 (and 3): the code for the step that's due. */
const checkStep = async (userId: string, sid: string, reauthId: string, given: string): Promise<ReauthResult> => {
  if (!UUID.test(reauthId)) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');
  const v = await prisma.userVerification.findFirst({
    where: { id: reauthId, userId, isVerified: false, target: { startsWith: `${PREFIX}${sid}|` } },
    select: { id: true, target: true, expiresAt: true },
  });
  if (!v?.target) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');
  if (!v.expiresAt || isOTPExpired(v.expiresAt)) throw new ReauthError('That code has expired. Send a new one.', 'REAUTH_EXPIRED');
  const [step, ...rest] = stepsOf(v.target);
  if (!step) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');

  const user = await loadUser(userId);
  // 2-step changed since the check started (e.g. on another device): start again.
  if (step !== 'password_email' && twoStepOf(user) !== step) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');

  // Counted before it's checked: five wrong and this check is dead (a new code, or the password again).
  const tooMany = step === 'totp' ? TOO_MANY_APP_CODES : TOO_MANY_CODES;
  const attempt = await claimCodeAttempt(v.id);
  if (!attempt) throw new TooManyCodeAttemptsError(tooMany);
  const wrong = (message: string): never => {
    throw attempt.last ? new TooManyCodeAttemptsError(tooMany) : new ReauthError(message);
  };
  const code = (given ?? '').trim();

  if (step !== 'password_email' && looksLikeBackupCode(code)) {
    // A 2-step backup code works here as it does at sign-in (lost phone). Each works once.
    if (!(await useBackupCode(userId, code))) {
      wrong("That backup code didn't work. It may have been used already. Try another one.");
    }
  } else if (step === 'totp') {
    const store = readTotpStore(user.totpSecret);
    const matched = verifyTotp(store.s!, code, { afterStep: store.ls });
    if (matched === null) {
      if (verifyTotp(store.s!, code) !== null) wrong(JUST_USED);
      wrong(CODE_MISMATCH);
    }
    // Same replay guard as sign-in: a code works once.
    const saved = await prisma.user.updateMany({
      where: { id: userId, totpSecret: user.totpSecret },
      data: { totpSecret: writeTotpStore({ ...store, ls: matched! }) },
    });
    if (!saved.count) wrong(JUST_USED);
  } else if (!sameCode(attempt.code, code)) {
    wrong(CODE_MISMATCH);
  }

  if (rest.length) {
    // The emailed code stood in for the password; now the 2-step code.
    const next = rest[0];
    if (sendsCode(next)) await takeCodeSend('reauth', { userId });
    const nextCode = sendsCode(next) ? generateOTP() : null;
    const moved = await prisma.userVerification.updateMany({
      where: { id: v.id, target: v.target, isVerified: false },
      data: { target: targetFor(sid, rest), verificationCode: nextCode, attempts: 0, expiresAt: getOTPExpiry(config.otpExpiryMinutes) },
    });
    if (!moved.count) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');
    send(user, next, nextCode);
    return challenge(v.id, user, next);
  }

  const done = await prisma.userVerification.updateMany({
    where: { id: v.id, target: v.target, isVerified: false },
    data: { target: targetFor(sid, DONE), verificationCode: null, isVerified: true, expiresAt: minutesFromNow(REAUTH_MINUTES) },
  });
  if (!done.count) throw new ReauthError(CHECK_EXPIRED, 'REAUTH_EXPIRED');
  return { reauth_token: v.id, expires_in: REAUTH_MINUTES * 60 };
};

/**
 * POST /auth/reauth
 *   { password }              → token, or the 2-step code is due
 *   { email_code: true }      → (Google/Apple accounts) a code is emailed instead of the password
 *   { reauth_id, code }       → token, or the next code is due
 */
export const confirmItsYou = async (
  userId: string,
  sessionId: string | undefined,
  body: { password?: unknown; email_code?: unknown; reauth_id?: unknown; code?: unknown }
): Promise<ReauthResult> => {
  const sid = sessionKey(sessionId);
  if (typeof body.reauth_id === 'string' && body.reauth_id) {
    return checkStep(userId, sid, body.reauth_id, typeof body.code === 'string' ? body.code : '');
  }
  return begin(userId, sid, body);
};

/**
 * The gate on every sensitive change. No token: an app from before this check, so it's refused
 * with `missing` ("Update the app…"). A token that's expired, from another session or account: refused.
 */
export const requireReauth = async (userId: string, proof: ReauthProof, missing: string = REAUTH_UPDATE_APP) => {
  const token = proof.token;
  if (typeof token !== 'string' || !token) throw new ReauthError(missing, 'REAUTH_REQUIRED');
  if (!UUID.test(token)) throw new ReauthError(CONFIRM_AGAIN, 'REAUTH_EXPIRED');
  const ok = await prisma.userVerification.findFirst({
    where: {
      id: token,
      userId,
      isVerified: true,
      target: targetFor(sessionKey(proof.sid), DONE),
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (!ok) throw new ReauthError(CONFIRM_AGAIN, 'REAUTH_EXPIRED');
};
