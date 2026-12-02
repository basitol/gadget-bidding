import prisma from '../../config/prisma';
import config from '../../config';
import { TwoFactorMethod, User } from '@gadget-bidding/shared';
import { generateOTP, getOTPExpiry, isOTPExpired } from '../../utils/otp';
import { sendOTPSMS } from '../notification/sms.service';
import logger from '../../utils/logger';
import { USER_SELECT, maskEmail, maskPhone, toE164Phone, toPublicUser } from './auth.service';
import {
  PENDING_TOTP_MINUTES,
  buildOtpAuthUri,
  generateTotpSecret,
  readTotpStore,
  verifyTotp,
  writeTotpStore,
} from './totp';
import { forgetTrustedDevices } from './trustedDevices';
import { backupCodesLeft, makeBackupCodes } from './backupCodes';
import { TOO_MANY_CODES, TooManyCodeAttemptsError, checkRowCode, claimCodeAttempt } from './codeAttempts';
import { requireReauth, type ReauthProof } from './reauth.service';
import { signOutOtherSessions } from './sessions';
import { takeCodeSend } from './accountLimits';
import { PHONE_HELP, mayText } from './phone';

/**
 * Setting up 2-step sign-in with an authenticator app or text messages
 * (sellers protect payouts with it). The emailed code is still switched on
 * and off with PUT /auth/2fa.
 *
 * App:  setup → { secret, otpauth_uri } (kept as pending, the live method is untouched)
 *       confirm with the app's first code → method 'totp'
 * Text: setup → texts a code to the business phone (a user_verifications row,
 *       target "two_factor_setup|<phone>") → confirm → method 'sms', that phone
 *
 * Starting a set-up needs a "Confirm it's you" token (ROADMAP #22). Confirming counts each guess
 * (ROADMAP #21): the app set-up on a "two_factor_app_setup" row with no code, the text on its own row.
 */

export type SetupMethod = Extract<TwoFactorMethod, 'totp' | 'sms'>;

const SETUP_TARGET = 'two_factor_setup|';
/** Counts guesses at the first authenticator code (the pending secret lives in users.totp_secret). */
const APP_SETUP_TARGET = 'two_factor_app_setup';
const TOO_MANY_APP = 'Too many wrong codes. Start again.';

const loadUser = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      phoneNumber: true,
      twoFactorEnabled: true,
      twoFactorMethod: true,
      totpSecret: true,
      twoFactorPhone: true,
      deletedAt: true,
      sellerApplication: { select: { businessPhone: true } },
    },
  });
  if (!user || user.deletedAt) throw new Error('Account not found');
  return user;
};

const liveMethod = (user: { twoFactorEnabled: boolean; twoFactorMethod: string | null }) =>
  user.twoFactorEnabled ? ((user.twoFactorMethod as TwoFactorMethod | null) ?? 'email') : null;

/** GET /auth/2fa */
export const getTwoFactorStatus = async (userId: string) => {
  const user = await loadUser(userId);
  const smsPhone = user.twoFactorPhone || user.sellerApplication?.businessPhone || null;
  const method = liveMethod(user);
  // Backup codes exist only alongside the authenticator app.
  const codes = method === 'totp' ? await backupCodesLeft(userId) : { left: 0, total: 0 };
  return {
    enabled: user.twoFactorEnabled,
    method,
    email_hint: user.email ? maskEmail(user.email) : null,
    sms_phone_hint: smsPhone ? maskPhone(smsPhone) : null,
    backup_codes_left: codes.left,
    backup_codes_total: codes.total,
  };
};

/** POST /auth/2fa/setup */
export const startTwoFactorSetup = async (
  userId: string,
  method: SetupMethod,
  reauth: ReauthProof
): Promise<{ secret: string; otpauth_uri: string } | { verification_id: string; phone_hint: string }> => {
  await requireReauth(userId, reauth);
  const user = await loadUser(userId);

  if (method === 'totp') {
    const secret = generateTotpSecret();
    const store = readTotpStore(user.totpSecret);
    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: { totpSecret: writeTotpStore({ ...store, p: secret, pt: Date.now() }) },
      }),
      // A fresh 5 guesses for the new key's first code.
      prisma.userVerification.deleteMany({ where: { userId, target: APP_SETUP_TARGET } }),
      prisma.userVerification.create({
        data: {
          userId,
          verificationType: 'email',
          target: APP_SETUP_TARGET,
          expiresAt: new Date(Date.now() + PENDING_TOTP_MINUTES * 60_000),
        },
      }),
    ]);
    return { secret, otpauth_uri: buildOtpAuthUri(secret, user.email || user.phoneNumber) };
  }

  const businessPhone = user.sellerApplication?.businessPhone;
  if (!businessPhone) throw new Error('Add your business phone to your seller details first.');
  const phone = toE164Phone(businessPhone);
  if (!mayText(phone)) throw new Error(PHONE_HELP);
  await takeCodeSend('setup', { userId });
  const otp = generateOTP();
  // Only the newest code counts.
  await prisma.userVerification.deleteMany({
    where: { userId, verificationType: 'phone', target: { startsWith: SETUP_TARGET } },
  });
  const v = await prisma.userVerification.create({
    data: {
      userId,
      verificationType: 'phone',
      verificationCode: otp,
      target: `${SETUP_TARGET}${phone}`,
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });
  sendOTPSMS(phone, otp).catch(err => logger.error('Failed to text 2-step set-up code:', err));
  if (config.nodeEnv === 'development') logger.info(`[DEV] 2-step set-up code for user ${userId}: ${otp}`);
  return { verification_id: v.id, phone_hint: maskPhone(phone) };
};

/**
 * POST /auth/2fa/confirm: turns 2-step on with that method and returns the updated user.
 * `backup_codes: true` (app only) also makes the first set of backup codes and returns them once:
 * the set-up was already confirmed with the password, and the new app's code can't be used twice.
 */
export const confirmTwoFactorSetup = async (
  userId: string,
  data: { method: SetupMethod; code: string; verification_id?: string; backup_codes?: boolean },
  /** The session confirming: it stays signed in, every other one is signed out (2-step changed). */
  sid?: string
): Promise<User & { backup_codes?: string[] }> => {
  const user = await loadUser(userId);
  const was = liveMethod(user);
  let update: {
    twoFactorEnabled: true;
    twoFactorMethod: SetupMethod;
    totpSecret: string | null;
    twoFactorPhone: string | null;
    twoFactorEnabledAt?: Date;
  };
  let setupRowId: string | null = null;

  if (data.method === 'totp') {
    const store = readTotpStore(user.totpSecret);
    const counter = await prisma.userVerification.findFirst({
      where: { userId, target: APP_SETUP_TARGET },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!store.p || !store.pt || Date.now() - store.pt > PENDING_TOTP_MINUTES * 60_000 || !counter) {
      throw new Error('This set-up has expired. Start again.');
    }
    // Counted before it's checked: five wrong and they start the set-up again (a new key).
    const attempt = await claimCodeAttempt(counter.id);
    if (!attempt) throw new TooManyCodeAttemptsError(TOO_MANY_APP);
    const step = verifyTotp(store.p, data.code);
    if (step === null) {
      if (attempt.last) throw new TooManyCodeAttemptsError(TOO_MANY_APP);
      throw new Error("That code didn't match. Check your phone's time is set automatically, then try the newest code.");
    }
    update = {
      twoFactorEnabled: true,
      twoFactorMethod: 'totp',
      totpSecret: writeTotpStore({ s: store.p, ls: step }),
      twoFactorPhone: null,
    };
  } else {
    const v = data.verification_id
      ? await prisma.userVerification.findFirst({
          where: { id: data.verification_id, userId, verificationType: 'phone', target: { startsWith: SETUP_TARGET } },
        })
      : null;
    if (!v?.target) throw new Error('This code has expired. Send a new one.');
    if (!v.expiresAt || isOTPExpired(v.expiresAt)) throw new Error('This code has expired. Send a new one.');
    if (!(await checkRowCode(v.id, data.code, TOO_MANY_CODES))) throw new Error("That code didn't match. Try again.");
    setupRowId = v.id;
    update = {
      twoFactorEnabled: true,
      twoFactorMethod: 'sms',
      totpSecret: null,
      twoFactorPhone: v.target.slice(SETUP_TARGET.length),
    };
  }

  // "Added" in Settings › My account: a new app or phone counts as added now.
  update.twoFactorEnabledAt = new Date();

  const updated = await prisma.$transaction(async tx => {
    if (setupRowId) {
      const spent = await tx.userVerification.deleteMany({ where: { id: setupRowId } });
      if (!spent.count) throw new Error('This code has expired. Send a new one.');
    } else {
      // A second confirm (or a new set-up) got there first.
      const same = await tx.user.count({ where: { id: userId, totpSecret: user.totpSecret } });
      if (!same) throw new Error('This set-up has changed. Start again.');
      await tx.userVerification.deleteMany({ where: { userId, target: APP_SETUP_TARGET } });
    }
    const row = await tx.user.update({ where: { id: userId }, data: update, select: USER_SELECT });
    // Phones trusted under another method have to pass this one.
    if (was !== update.twoFactorMethod) await forgetTrustedDevices(userId, tx);
    // 2-step is on now, on another method, or on a new phone / app key: other sessions sign in again.
    await signOutOtherSessions(userId, sid, tx);
    const codes = data.backup_codes === true && update.twoFactorMethod === 'totp' ? await makeBackupCodes(userId, tx) : null;
    return { row, codes };
  });

  logger.info(`2-step sign-in on (${update.twoFactorMethod}) for user ${userId}`);
  return { ...toPublicUser(updated.row), ...(updated.codes ? { backup_codes: updated.codes } : {}) };
};

/**
 * POST /auth/2fa/backup-codes: a new set of backup codes (the old ones stop working) for anyone with
 * 2-step by authenticator app on. Needs "Confirm it's you" (password and the app code, or a backup
 * code). Emailed and texted 2-step have no backup codes. Team members use POST /admin/me/backup-codes.
 */
export const newBackupCodes = async (userId: string, reauth: ReauthProof): Promise<{ codes: string[] }> => {
  const user = await loadUser(userId);
  if (liveMethod(user) !== 'totp') {
    throw new Error('Backup codes come with 2-step sign-in by authenticator app. Set that up first.');
  }
  await requireReauth(userId, reauth);
  const codes = await makeBackupCodes(userId);
  logger.info(`New backup codes made for user ${userId}`);
  return { codes };
};
