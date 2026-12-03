import { randomUUID } from 'crypto';
import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import type { User as UserRow } from '../../generated/prisma';
import { hashPassword, comparePassword } from '../../utils/password';
import { generateAccessToken, generateRefreshToken } from '../../utils/jwt';
import { generateOTP, getOTPExpiry, isOTPExpired } from '../../utils/otp';
import { sendOTPSMS } from '../notification/sms.service';
import { sendAccountExistsEmail, sendOTPEmail, sendPasswordResetEmail } from '../notification/email.service';
import config from '../../config';
import {
  AccountType,
  User,
  UserRegistration,
  UserLogin,
  SocialLoginRequest,
  SocialProvider,
  AuthTokens,
  OTPVerification,
  roleForAccountType,
  assertAccountTypeAccess,
  normalizeUserRole,
  TwoFactorMethod,
} from '@gadget-bidding/shared';
import * as socialAuth from './socialAuth.service';
import { readTotpStore, verifyTotp, writeTotpStore } from './totp';
import { forgetTrustedDevices, hashDeviceId, isTrustedDevice, trustDevice } from './trustedDevices';
import { clearBackupCodes, looksLikeBackupCode, useBackupCode } from './backupCodes';
import { otherSessionsRevoke, type ClientInfo } from './sessions';
import {
  OTP_STAND_IN_PREFIX,
  RESET_STAND_IN_PREFIX,
  TOO_MANY_SIGN_IN_CODES,
  TooManyCodeAttemptsError,
  checkRowCode,
  claimCodeAttempt,
  sameCode,
} from './codeAttempts';
import { requireReauth, type ReauthProof } from './reauth.service';
import { takeCodeSend } from './accountLimits';
import { PHONE_HELP, acceptablePhone } from './phone';
import logger from '../../utils/logger';
import { recordAuditEventSafe } from '../audit/audit.service';

export const USER_SELECT: {
  id: true;
  phoneNumber: true;
  email: true;
  username: true;
  twoFactorEnabled: true;
  twoFactorMethod: true;
  fullName: true;
  avatarUrl: true;
  role: true;
  isVerified: true;
  isActive: true;
  businessName: true;
  cacNumber: true;
  sellerKybStatus: true;
  sellerKybRejectionReason: true;
  createdAt: true;
  updatedAt: true;
} = {
  id: true,
  phoneNumber: true,
  email: true,
  username: true,
  twoFactorEnabled: true,
  twoFactorMethod: true,
  fullName: true,
  avatarUrl: true,
  role: true,
  isVerified: true,
  isActive: true,
  businessName: true,
  cacNumber: true,
  sellerKybStatus: true,
  sellerKybRejectionReason: true,
  createdAt: true,
  updatedAt: true,
};

export const toPublicUser = (user: Record<string, any>): User =>
  ({
    id: user.id,
    phone_number: user.phoneNumber,
    email: user.email || undefined,
    username: user.username || undefined,
    two_factor_enabled: user.twoFactorEnabled ?? false,
    // Older accounts with 2-step on have no method saved: that's the emailed code.
    two_factor_method: user.twoFactorEnabled ? ((user.twoFactorMethod as TwoFactorMethod | null) ?? 'email') : null,
    full_name: user.fullName,
    avatar_url: user.avatarUrl || undefined,
    role: normalizeUserRole(user.role),
    is_verified: user.isVerified || false,
    is_active: user.isActive || true,
    business_name: user.businessName || undefined,
    cac_number: user.cacNumber || undefined,
    seller_kyb_status: user.sellerKybStatus || 'not_started',
    seller_kyb_rejection_reason: user.sellerKybRejectionReason || undefined,
    created_at: user.createdAt?.toISOString() || new Date().toISOString(),
    updated_at: user.updatedAt?.toISOString() || new Date().toISOString(),
  } as unknown as User);

/**
 * Generate an access + refresh token pair for a user and persist the refresh
 * token so the session survives app restarts.
 */
export async function issueTokensForUser(
  user: Record<string, any>,
  db: Pick<typeof prisma, 'refreshToken'> = prisma,
  /** The browser or phone signing in, for "Where you're signed in". */
  client?: ClientInfo
) {
  const tokenPayload = {
    user_id: user.id,
    phone_number: user.phoneNumber,
    role: normalizeUserRole(user.role),
    full_name: user.fullName,
  };

  // The session's id goes in the access token, so signing out a device ends it straight away.
  const sid = randomUUID();
  const access_token = generateAccessToken({ ...tokenPayload, sid });
  const refresh_token = generateRefreshToken(tokenPayload);

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);

  await db.refreshToken.create({
    data: {
      id: sid,
      userId: user.id,
      token: refresh_token,
      expiresAt,
      lastUsedAt: new Date(),
      ...(client && (client.ip || client.user_agent) ? { deviceInfo: { ...client } } : {}),
    },
  });

  return { access_token, refresh_token };
}

/**
 * Register a new user
 */
export const registerUser = async (
  data: UserRegistration
): Promise<{ verification_id: string }> => {
  if (data.accepted_terms !== true) {
    throw new Error(
      'You must accept the Terms of Service and Privacy Policy to create an account'
    );
  }
  // Nigerian mobiles only (+999 test numbers outside production): texts to anywhere else cost us.
  const phone = acceptablePhone(data.phone_number);
  if (!phone) throw new Error(PHONE_HELP);
  const email = data.email ? normalizeEmail(data.email) : null;

  // Hash first, whichever way it goes, so the answer takes as long for a taken number or email.
  const passwordHash = await hashPassword(data.password);

  const existingUser = await prisma.user.findFirst({
    where: {
      OR: [{ phoneNumber: phone }, ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : [])],
    },
    select: { id: true, email: true },
  });
  if (existingUser) {
    // Same answer as a new account (nobody can probe for accounts here). Nothing is texted; the
    // account's own email gets a note saying to log in instead.
    return { verification_id: await otpStandIn(existingUser.email ? { email: existingUser.email } : { phone }, existingUser.email) };
  }

  return prisma.$transaction(async tx => {
    // Create user with wallet
    const user = await tx.user.create({
      data: {
        phoneNumber: phone,
        email,
        fullName: data.full_name,
        passwordHash,
        role: roleForAccountType(data.account_type),
        acceptedTermsAt: new Date(),
        wallet: {
          create: {
            balance: 0,
            currency: 'NGN',
          },
        },
      },
      select: USER_SELECT,
    });

    // Generate OTP
    const otp = generateOTP();
    const expiresAt = getOTPExpiry(config.otpExpiryMinutes);

    // Store verification code
    const verification = await tx.userVerification.create({
      data: {
        userId: user.id,
        verificationType: 'phone',
        verificationCode: otp,
        expiresAt,
      },
    });

    // Send OTP via email when available, otherwise SMS (don't block on this)
    if (user.email) {
      sendOTPEmail(user.email, otp, 'signup').catch(err => {
        logger.error('Failed to send OTP email:', err);
      });
    } else {
      sendOTPSMS(user.phoneNumber, otp).catch(err => {
        logger.error('Failed to send OTP SMS:', err);
      });
    }

    if (config.nodeEnv === 'development') {
      logger.info(`[DEV] OTP for ${phone}: ${otp}`);
    }

    logger.info(`User registered: ${user.id}`);

    return { verification_id: verification.id };
  });
};

/**
 * A phone sign-up code that can never be right: what register and resend-otp hand out when the
 * account exists already, is verified, or doesn't exist. Wrong guesses, "too many" and the hourly
 * limits answer exactly as for a real code. `notify`: that account's email, told to log in instead.
 */
const otpStandIn = async (owner: { email: string } | { phone: string }, notify?: string | null): Promise<string> => {
  await takeCodeSend('otp', owner);
  const typed = 'email' in owner ? owner.email.toLowerCase() : owner.phone;
  const v = await prisma.userVerification.create({
    data: {
      verificationType: 'phone',
      target: `${OTP_STAND_IN_PREFIX}${typed}`.slice(0, 255),
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });
  if (notify) sendAccountExistsEmail(notify).catch(err => logger.error('Failed to send account-exists email:', err));
  return v.id;
};

/**
 * Verify OTP
 */
export const verifyOTP = async (data: OTPVerification): Promise<AuthTokens> => {
  // Only a phone sign-up code (type phone, no target) for an account not yet verified. Any other row
  // (password reset, 2-step sign-in, contact change, 2-step set-up) must never sign anyone in here:
  // a reset code used to hand out tokens past 2-step and a suspension.
  // Stand-in rows (register / resend-otp for an account that exists, is verified or doesn't exist)
  // answer like a real code that's wrong: they have no code.
  const verification = await prisma.userVerification.findFirst({
    where: {
      id: data.verification_id,
      verificationType: 'phone',
      isVerified: false,
      OR: [{ target: null }, { target: { startsWith: OTP_STAND_IN_PREFIX }, userId: null }],
    },
    select: { id: true, userId: true, expiresAt: true, user: { select: { isVerified: true } } },
  });
  if (!verification || (verification.userId && verification.user?.isVerified === true)) {
    throw new Error('Invalid or already used verification code');
  }
  if (verification.expiresAt && isOTPExpired(new Date(verification.expiresAt))) {
    throw new Error('OTP has expired. Please request a new one');
  }
  // Counted before comparing, outside the transaction below so a wrong code can't roll the count back.
  if (!(await checkRowCode(verification.id, data.otp)) || !verification.userId) {
    throw new Error('Invalid OTP code');
  }

  return prisma.$transaction(async tx => {
    // Mark verification as complete (once: two right guesses at the same moment don't both sign in).
    const spent = await tx.userVerification.updateMany({
      where: { id: verification.id, isVerified: false },
      data: { isVerified: true },
    });
    if (!spent.count) throw new Error('Invalid or already used verification code');

    const updatedUser = await tx.user.update({
      where: { id: verification.userId! },
      data: { isVerified: true },
      select: USER_SELECT,
    });

    // A session with an id like every other sign-in (signing out ends its access token at once).
    const { access_token, refresh_token } = await issueTokensForUser(updatedUser, tx);

    logger.info(`User verified: ${updatedUser.id}`);

    // Transform to match expected User type
    const transformedUser = {
      id: updatedUser.id,
      phone_number: updatedUser.phoneNumber,
      email: updatedUser.email || undefined,
      full_name: updatedUser.fullName,
      avatar_url: updatedUser.avatarUrl || undefined,
      role: normalizeUserRole(updatedUser.role),
      is_verified: updatedUser.isVerified || false,
      is_active: updatedUser.isActive || true,
      created_at:
        updatedUser.createdAt?.toISOString() || new Date().toISOString(),
      updated_at:
        updatedUser.updatedAt?.toISOString() || new Date().toISOString(),
    } as unknown as User;

    return { access_token, refresh_token, user: transformedUser };
  });
};

/** How a sign-in request arrived: the app side, the phone (2-step trusts it once it passes), the browser. */
export type SignInContext = {
  account_type?: AccountType;
  device_id?: string;
  device_label?: string;
  client?: ClientInfo;
};

/** 2-step is on and this phone isn't trusted: no tokens yet, POST /auth/login/2fa finishes. */
export type TwoFactorChallengeResponse = Awaited<ReturnType<typeof startTwoFactorChallenge>>;
export type SignInResult = AuthTokens | TwoFactorChallengeResponse;

/**
 * Login user with an email address or phone number
 */
export const loginUser = async (data: UserLogin & SignInContext): Promise<SignInResult> => {
  const identifier = data.identifier.trim();

  // Find user by email (case-insensitive) or phone number
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { phoneNumber: identifier },
        ...(identifier.includes('@')
          ? [{ email: { equals: identifier, mode: 'insensitive' as const } }]
          : []),
      ],
    },
  });

  if (!user) {
    // Compare anyway, so an unknown email or number takes as long to refuse as a wrong password.
    await comparePassword(data.password, await dummyPasswordHash());
    throw new Error('Invalid email/phone number or password');
  }

  // Verify password (before saying anything about the account, so a wrong password learns nothing)
  const isPasswordValid = await comparePassword(
    data.password,
    user.passwordHash
  );

  if (!isPasswordValid) {
    throw new Error('Invalid email/phone number or password');
  }

  // Password was right: the same checks and 2-step code as every other way in (Google, Apple).
  await assertCanSignIn(user, data.account_type);
  return finishSignIn(user, data, 'password');
};

/** A real hash of a random password, made once: compared against when there's no account. */
let dummyHash: Promise<string> | null = null;
const dummyPasswordHash = () => (dummyHash ??= hashPassword(randomUUID()));

/** A paused team account: when, and the reason the admin who paused it gave. */
export type PauseDetails = { email: string | null; paused_at: string | null; reason: string | null };

export class AccountPausedError extends Error {
  readonly code = 'ADMIN_PAUSED';
  constructor(public details: PauseDetails) {
    super('Your admin access is paused.');
  }
}

/** From the audit log entry that switched the account off (PATCH /admin/users/:id with a reason). */
export const pauseDetailsFor = async (user: { id: string; email: string | null }): Promise<PauseDetails> => {
  const entry = await prisma.auditLog.findFirst({
    where: { action: 'user_update', resourceType: 'user', resourceId: user.id, changes: { path: ['is_active'], equals: false } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, changes: true },
  });
  const changes = (entry?.changes ?? {}) as { reason?: unknown };
  return {
    email: user.email,
    paused_at: entry?.createdAt?.toISOString() ?? null,
    reason: typeof changes.reason === 'string' ? changes.reason : null,
  };
};

/** Store staff sign in only while they're on a team and the store is open. */
const assertStaffOnTeam = async (user: { id: string; role: string }) => {
  if (user.role !== 'staff') return;
  const team = await prisma.storeStaff.findUnique({
    where: { userId: user.id },
    select: { seller: { select: { storeClosedAt: true } } },
  });
  if (!team) throw new Error("You're no longer on a store team. Ask the store owner to add you again.");
  if (team.seller.storeClosedAt) throw new Error('This store is closed, so staff sign-in is off.');
};

/* ---------------- 2-step sign-in ---------------- */

/*
 * Methods: 'email' (emailed code), 'totp' (authenticator app), 'sms' (texted code).
 * A sign-in challenge is a user_verifications row (the DB only allows type
 * phone | email | kyc, so every challenge uses 'email'); its target says how to check it:
 *   "login"                                  — emailed code, rows from before methods existed
 *   "login|<method>|<device hash>|<label>"   — device hash/label are empty when the app sent none
 */
const TWO_FACTOR = 'email';
const LOGIN_TARGET = 'login';
const LOGIN_ROWS = { OR: [{ target: LOGIN_TARGET }, { target: { startsWith: `${LOGIN_TARGET}|` } }] };
const SIGN_IN_EXPIRED = 'This sign-in has expired. Log in again.';
const CODE_MISMATCH = "That code didn't match. Try again.";

const loginTarget = (method: TwoFactorMethod, deviceHash?: string, label?: string) =>
  [LOGIN_TARGET, method, deviceHash ?? '', (label ?? '').replace(/\|/g, ' ').trim().slice(0, 60)].join('|');

const parseLoginTarget = (target: string): { method: TwoFactorMethod; deviceHash?: string; label?: string } => {
  if (target === LOGIN_TARGET) return { method: 'email' };
  const [, method, deviceHash, ...label] = target.split('|');
  return { method: method as TwoFactorMethod, deviceHash: deviceHash || undefined, label: label.join('|') || undefined };
};

export const maskEmail = (email: string) => {
  const [name, domain] = email.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
};

/** "+2348031234521" / "08031234521" / "2348031234521" → "+2348031234521" (Nigerian numbers without a code get +234). */
export const toE164Phone = (phone: string) => {
  const p = phone.replace(/[^\d+]/g, '');
  if (p.startsWith('+')) return p;
  if (p.startsWith('234')) return `+${p}`;
  return `+234${p.startsWith('0') ? p.slice(1) : p}`;
};

/** "0803 ••• 4521" */
export const maskPhone = (phone: string) => {
  const e164 = toE164Phone(phone);
  const local = e164.startsWith('+234') ? `0${e164.slice(4)}` : e164;
  return local.length < 8 ? '•••' : `${local.slice(0, 4)} ••• ${local.slice(-4)}`;
};

type TwoFactorUser = {
  id: string;
  email: string | null;
  twoFactorEnabled: boolean;
  twoFactorMethod: string | null;
  totpSecret: string | null;
  twoFactorPhone: string | null;
};

/** What sign-in (and "Confirm it's you") asks for, or null when 2-step is off. */
export const liveTwoFactorMethod = (user: TwoFactorUser): TwoFactorMethod | null => {
  if (!user.twoFactorEnabled) return null;
  const method = (user.twoFactorMethod ?? 'email') as TwoFactorMethod;
  if (method === 'totp' && readTotpStore(user.totpSecret).s) return 'totp';
  if (method === 'sms' && user.twoFactorPhone) return 'sms';
  // Older email set-ups never asked when the account had no email.
  if (method === 'email') return user.email ? 'email' : null;
  // An app or text set-up we can't use: fall back to the email code rather than let anyone in.
  if (user.email) return 'email';
  throw new Error("We couldn't check your 2-step sign-in. Contact support and we'll sort it out.");
};

const startTwoFactorChallenge = async (
  user: TwoFactorUser,
  method: TwoFactorMethod,
  deviceHash?: string,
  deviceLabel?: string
) => {
  // Emailed and texted codes: at most 10 an hour to one account (its own budget, apart from resets).
  if (method !== 'totp') await takeCodeSend('signin', { userId: user.id });
  // Only the newest challenge counts.
  await prisma.userVerification.deleteMany({
    where: { userId: user.id, verificationType: TWO_FACTOR, isVerified: false, ...LOGIN_ROWS },
  });
  // The authenticator app makes its own codes; nothing to send.
  const otp = method === 'totp' ? null : generateOTP();
  const v = await prisma.userVerification.create({
    data: {
      userId: user.id,
      verificationType: TWO_FACTOR,
      verificationCode: otp,
      target: loginTarget(method, deviceHash, deviceLabel),
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });
  const challenge = { two_factor_required: true as const, method, verification_id: v.id };

  if (method === 'email') {
    sendOTPEmail(user.email!, otp!, 'signin').catch(err => logger.error('Failed to send sign-in code:', err));
    if (config.nodeEnv === 'development') logger.info(`[DEV] Sign-in code for ${user.email}: ${otp}`);
    return { ...challenge, email_hint: maskEmail(user.email!) };
  }
  if (method === 'sms') {
    sendOTPSMS(user.twoFactorPhone!, otp!).catch(err => logger.error('Failed to text sign-in code:', err));
    if (config.nodeEnv === 'development') logger.info(`[DEV] Sign-in code for user ${user.id}: ${otp}`);
    return { ...challenge, phone_hint: maskPhone(user.twoFactorPhone!) };
  }
  return challenge;
};

/**
 * Who may sign in at all, however they proved who they are (password, Google or Apple).
 * Social sign-in runs this inside its transaction, so a refused sign-in links and creates nothing.
 */
const assertCanSignIn = async (user: UserRow, accountType?: AccountType) => {
  // Taken off the team in Settings › Team.
  if (user.role === 'admin' && user.teamRemovedAt) {
    throw new Error("You're no longer on the Gadgets Bidding team. Ask a Super admin to invite you again.");
  }

  // Switched off. Team members see who paused them, when and why.
  if (!user.isActive) {
    if (user.role === 'admin') throw new AccountPausedError(await pauseDetailsFor(user));
    // Suspended by our team: say until when, and how to appeal.
    const suspension = await prisma.accountRestriction.findFirst({
      where: { userId: user.id, kind: 'suspend', status: 'active' },
      select: { until: true },
    });
    if (suspension) {
      const until = suspension.until
        ? ` until ${suspension.until.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Africa/Lagos' })}`
        : '';
      throw new Error(`Your account is suspended${until}. Check your email for why, or reply to it to appeal.`);
    }
    throw new Error('Account has been deactivated. Please contact support');
  }

  // A seller who closed their store can't log in (they're still paid what's due). Our team reopens it.
  if (user.storeClosedAt) {
    throw new Error('This store is closed. Contact us to reopen it.');
  }

  // Check if user is verified
  if (!user.isVerified) {
    throw new Error('Please verify your account first');
  }

  assertAccountTypeAccess(accountType, user.role);
  await assertStaffOnTeam(user);
};

/**
 * The last step of every sign-in, after assertCanSignIn: with 2-step on, ask for a code unless this
 * phone already passed it (POST /auth/login/2fa then finishes); otherwise issue the tokens.
 */
const finishSignIn = async (
  user: UserRow,
  ctx: SignInContext,
  via: 'password' | SocialProvider
): Promise<SignInResult> => {
  const method = liveTwoFactorMethod(user);
  if (method) {
    const deviceHash = ctx.device_id ? hashDeviceId(ctx.device_id) : undefined;
    if (!deviceHash || !(await isTrustedDevice(user.id, deviceHash))) {
      return startTwoFactorChallenge(user, method, deviceHash, ctx.device_label);
    }
  }

  const { access_token, refresh_token } = await issueTokensForUser(user, prisma, ctx.client);
  logger.info(`User logged in with ${via}: ${user.id}`);
  return { access_token, refresh_token, user: toPublicUser(user) };
};

export const completeTwoFactorLogin = async (data: {
  verification_id: string;
  otp: string;
  account_type?: 'buyer' | 'seller';
  device_id?: string;
  device_label?: string;
  client?: ClientInfo;
}): Promise<AuthTokens> => {
  const v = await prisma.userVerification.findFirst({
    where: { id: data.verification_id, verificationType: TWO_FACTOR, ...LOGIN_ROWS },
    include: { user: true },
  });
  if (!v || !v.user || !v.target || v.isVerified) throw new Error(SIGN_IN_EXPIRED);
  if (!v.expiresAt || isOTPExpired(v.expiresAt)) throw new Error('That code has expired. Log in again.');
  const user = v.user;
  const challenge = parseLoginTarget(v.target);

  // The method changed since the code was asked for (e.g. 2-step was reset on another phone).
  let method: TwoFactorMethod | null = null;
  try {
    method = liveTwoFactorMethod(user);
  } catch {
    method = null;
  }
  if (challenge.method !== method) throw new Error(SIGN_IN_EXPIRED);

  // Every guess on this challenge counts (emailed or texted code, app code, backup code), before it's
  // checked. Five wrong and the challenge is dead: the authenticator secret stays, they sign in again.
  const attempt = await claimCodeAttempt(v.id);
  if (!attempt) throw new TooManyCodeAttemptsError(TOO_MANY_SIGN_IN_CODES);
  const wrong = (message: string): never => {
    throw attempt.last ? new TooManyCodeAttemptsError(TOO_MANY_SIGN_IN_CODES) : new Error(message);
  };

  if (looksLikeBackupCode(data.otp)) {
    // A backup code instead of the app (Settings › My account makes them). Each works once.
    if (!(await useBackupCode(user.id, data.otp))) {
      wrong("That backup code didn't work. It may have been used already. Try another one.");
    }
    logger.info(`User ${user.id} signed in with a backup code`);
  } else if (method === 'totp') {
    const store = readTotpStore(user.totpSecret);
    const step = verifyTotp(store.s!, data.otp, { afterStep: store.ls });
    if (step === null) {
      if (verifyTotp(store.s!, data.otp) !== null) {
        wrong('That code was just used. Wait for a new one in your app and try again.');
      }
      wrong(CODE_MISMATCH);
    }
    // Remember the step so the same code can't be used twice; the where clause loses a race cleanly.
    const saved = await prisma.user.updateMany({
      where: { id: user.id, totpSecret: user.totpSecret },
      data: { totpSecret: writeTotpStore({ ...store, ls: step! }) },
    });
    if (!saved.count) wrong('That code was just used. Wait for a new one in your app and try again.');
  } else if (!sameCode(attempt.code, data.otp)) {
    wrong(CODE_MISMATCH);
  }
  assertAccountTypeAccess(data.account_type, user.role);

  const spent = await prisma.userVerification.deleteMany({ where: { id: v.id } });
  if (!spent.count) throw new Error(SIGN_IN_EXPIRED);

  // Trust the phone that asked for the code, so it isn't asked again.
  const sameDevice = !data.device_id || hashDeviceId(data.device_id) === challenge.deviceHash;
  if (challenge.deviceHash && sameDevice) {
    await trustDevice(user.id, challenge.deviceHash, data.device_label?.trim().slice(0, 100) || challenge.label);
  }

  const { access_token, refresh_token } = await issueTokensForUser(user, prisma, data.client);
  logger.info(`User logged in with 2-step (${method}): ${user.id}`);
  return { access_token, refresh_token, user: toPublicUser(user) };
};

/**
 * PUT /auth/2fa: the emailed code on or off (buyer Security screen). Off clears every method.
 * Needs a "Confirm it's you" token (password, plus the current 2-step code when it's on).
 */
export const setTwoFactor = async (userId: string, enabled: boolean, reauth: ReauthProof) => {
  await requireReauth(userId, reauth);
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error('Account not found');
  if (enabled && !user.email) throw new Error('Add an email to your account first');

  const was = user.twoFactorEnabled ? user.twoFactorMethod ?? 'email' : null;
  const next: TwoFactorMethod | null = enabled ? 'email' : null;
  // Turning off, or moving from the app / text method to email, drops the old secret and phone,
  // and phones trusted under the old method have to pass again.
  const reset = !enabled || was !== next;
  // On, off or another method: every other session is signed out; this one stays.
  const changed = was !== next;
  await prisma.$transaction([
    ...(changed ? [prisma.refreshToken.updateMany(otherSessionsRevoke(userId, reauth.sid))] : []),
    prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: enabled,
        twoFactorMethod: next,
        ...(enabled && was !== next ? { twoFactorEnabledAt: new Date() } : {}),
        ...(enabled ? {} : { twoFactorEnabledAt: null }),
        ...(reset ? { totpSecret: null, twoFactorPhone: null } : {}),
      },
    }),
    ...(reset ? [forgetTrustedDevices(userId)] : []),
    // Backup codes belong to the authenticator app: they go when 2-step goes off or moves to email.
    ...(reset ? [clearBackupCodes(userId)] : []),
  ]);
  return { two_factor_enabled: enabled, two_factor_method: next };
};

/**
 * Refresh access token.
 *
 * Keep the refresh token stable for mobile sessions. The app can refresh from
 * API calls and socket reconnects at the same time; rotating on every refresh
 * creates a race where one request revokes the token while the other is still
 * using it, which forces the mobile client to clear auth.
 */
export const refreshAccessToken = async (
  refreshToken: string
): Promise<{ access_token: string; refresh_token: string; sid: string; role: string }> => {
  // Verify refresh token exists and is not revoked
  const tokenRecord = await prisma.refreshToken.findUnique({
    where: { token: refreshToken },
    include: { user: true },
  });

  if (!tokenRecord || tokenRecord.isRevoked || !tokenRecord.user) {
    throw new Error('Invalid or revoked refresh token');
  }

  // Check if token is expired
  if (new Date() > new Date(tokenRecord.expiresAt)) {
    throw new Error('Refresh token has expired. Please login again');
  }

  const user = tokenRecord.user;
  // A suspended or deleted account gets no new access token.
  if (user.isActive === false) throw new Error('Invalid or revoked refresh token');

  // Generate new access token (for the same session)
  const role = normalizeUserRole(user.role);
  const access_token = generateAccessToken({
    user_id: user.id,
    phone_number: user.phoneNumber,
    role,
    full_name: user.fullName,
    sid: tokenRecord.id,
  });
  prisma.refreshToken
    .update({ where: { id: tokenRecord.id }, data: { lastUsedAt: new Date() } })
    .catch(() => {});

  return { access_token, refresh_token: refreshToken, sid: tokenRecord.id, role };
};

/** The session (refresh_tokens row id) a refresh token belongs to, while it's live. */
export const sessionIdOf = async (refreshToken: string): Promise<string | null> => {
  const row = await prisma.refreshToken.findUnique({
    where: { token: refreshToken },
    select: { id: true, isRevoked: true, expiresAt: true },
  });
  return row && !row.isRevoked && row.expiresAt > new Date() ? row.id : null;
};

/**
 * Logout user (revoke refresh token)
 */
export const logoutUser = async (refreshToken: string): Promise<void> => {
  await prisma.refreshToken.updateMany({
    where: { token: refreshToken },
    data: { isRevoked: true },
  });

  logger.info('User logged out');
};

/**
 * Resend OTP
 */
export const resendOTP = async (
  rawIdentifier: string
): Promise<{ verification_id: string; phone_number: string; email?: string }> => {
  const identifier = String(rawIdentifier ?? '').trim();
  // The answer only echoes what was typed (never the account's other email or number), and is the
  // same whether there's an unverified account, a verified one or none: older apps show it on the
  // code screen and send it back for "Resend".
  const echo = identifier.includes('@')
    ? { phone_number: identifier, email: identifier.toLowerCase() }
    : { phone_number: identifier };

  // Accept a phone number or an email, same as login — a user who signed
  // up with both shouldn't be stuck if they only remember one.
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { phoneNumber: identifier },
        { email: { equals: identifier, mode: 'insensitive' } },
      ],
    },
    select: { id: true, isVerified: true },
  });
  if (!user || user.isVerified) {
    const owner = identifier.includes('@') ? { email: identifier } : { phone: identifier };
    return { verification_id: await otpStandIn(owner), ...echo };
  }
  await takeCodeSend('otp', { userId: user.id });
  const accountId = user.id;

  return prisma.$transaction(async tx => {
    const user = await tx.user.findUniqueOrThrow({ where: { id: accountId } });

    // Generate new OTP
    const otp = generateOTP();
    const expiresAt = getOTPExpiry(config.otpExpiryMinutes);

    // Only the newest code counts (each code has its own 5 guesses; old ones mustn't stay usable).
    await tx.userVerification.deleteMany({
      where: { userId: user.id, verificationType: 'phone', target: null, isVerified: false },
    });

    // Store new verification code
    const verification = await tx.userVerification.create({
      data: {
        userId: user.id,
        verificationType: 'phone',
        verificationCode: otp,
        expiresAt,
      },
    });

    // Send OTP via email when available, otherwise SMS (don't block on this)
    if (user.email) {
      sendOTPEmail(user.email, otp, 'signup').catch(err => {
        logger.error('Failed to send OTP email:', err);
      });
    } else {
      sendOTPSMS(user.phoneNumber, otp).catch(err => {
        logger.error('Failed to send OTP SMS:', err);
      });
    }

    if (config.nodeEnv === 'development') {
      logger.info(`[DEV] OTP for user ${user.id}: ${otp}`);
    }

    logger.info(`OTP resent for user ${user.id}`);

    return { verification_id: verification.id, ...echo };
  });
};

/** Reserve a phone-number space that can never collide with real (+234) numbers. */
const SYNTHETIC_PHONE_PREFIX = '+9';

export const makeSyntheticPhone = async (): Promise<string> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const digits = Array.from({ length: 12 }, () =>
      Math.floor(Math.random() * 10)
    ).join('');
    const candidate = `${SYNTHETIC_PHONE_PREFIX}${digits}`; // +9 + 12 digits = 14 chars
    const existing = await prisma.user.findUnique({
      where: { phoneNumber: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }
  throw new Error('Unable to allocate a phone number for this account');
};

/**
 * Sign in (or sign up) with a Google/Apple identity token.
 *
 * - Existing social account -> login as that user
 * - No social account but email matches an existing user -> link the provider
 *   and login (keeps wallet, bids, and orders on the same account)
 * - Otherwise create a new verified user with a synthetic phone number
 *
 * Then the same gate as password sign-in: account checks, and the 2-step code when it's on
 * (unless this phone already passed it). A 2-step account gets a challenge, not tokens.
 */
export const socialLogin = async (
  data: SocialLoginRequest & Omit<SignInContext, 'account_type'>
): Promise<SignInResult> => {
  const identity =
    data.provider === 'apple'
      ? await socialAuth.verifyAppleIdToken(data.id_token)
      : await socialAuth.verifyGoogleIdToken(data.id_token);

  const provider: SocialProvider = data.provider;
  const providerUserId = identity.providerUserId;

  let user: UserRow;
  try {
    user = await runSocialLoginTransaction(data, provider, providerUserId, identity);
  } catch (error: any) {
    // Two concurrent sign-ins for the same identity (e.g. a client sending
    // the request twice) can both pass the "no existing link" check and
    // then race to create the same social_accounts row. Rather than fail
    // the loser, sign in to the account the winner just created/linked.
    if (error?.code !== 'P2002') throw error;
    const existing = await prisma.socialAccount.findUnique({
      where: { provider_providerUserId: { provider, providerUserId } },
      include: { user: true },
    });
    if (!existing?.user) throw error;
    user = existing.user;
    await assertCanSignIn(user, data.account_type);
  }

  return finishSignIn(user, data, provider);
};

/** Google/Apple can't join this account by email: they sign in with the password and link it in Settings. */
export class SocialLinkRefusedError extends Error {
  readonly status = 409;
  readonly code = 'LINK_IN_SETTINGS';
  constructor(provider: SocialProvider, accountType?: AccountType) {
    const name = provider === 'apple' ? 'Apple' : 'Google';
    // Where the app keeps the "Sign in with" rows: Profile › Password & security, or the seller's Store › 2-step sign-in.
    const where = accountType === 'seller' ? 'Store › 2-step sign-in' : 'Settings › Password & security';
    super(`There's already an account with this email. Log in with your password, then link ${name} in ${where}.`);
  }
}

/** Find, link or create the account for this identity; refused sign-ins roll back (nothing linked). */
async function runSocialLoginTransaction(
  data: SocialLoginRequest,
  provider: SocialProvider,
  providerUserId: string,
  identity: socialAuth.SocialIdentity
): Promise<UserRow> {
  return prisma.$transaction(async tx => {
    const existing = await tx.socialAccount.findUnique({
      where: {
        provider_providerUserId: {
          provider,
          providerUserId,
        },
      },
      include: { user: true },
    });

    let user: UserRow | null = existing?.user ?? null;

    if (!user && identity.email) {
      const emailMatch = await tx.user.findFirst({
        where: { email: { equals: identity.email, mode: 'insensitive' } },
      });
      if (emailMatch) {
        // Joins the existing account only when both sides have verified the email (owner, 2026-12-02).
        // Otherwise someone who registered that email first (or a provider account with an unproven
        // email) could share the account: they sign in with the password and link it in Settings.
        if (!identity.emailVerified || !emailMatch.email || !emailMatch.isVerified) {
          throw new SocialLinkRefusedError(provider, data.account_type);
        }
        user = emailMatch;
        await tx.socialAccount.create({
          data: { userId: emailMatch.id, provider, providerUserId, email: identity.email },
        });
      }
    }

    if (!user) {
      if (data.accepted_terms !== true) {
        throw new Error(
          'You must accept the Terms of Service and Privacy Policy to create an account'
        );
      }

      const phoneNumber = await makeSyntheticPhone();
      const randomPassword = await hashPassword(
        `${providerUserId}${Date.now()}${Math.random()}`
      );
      user = await tx.user.create({
        data: {
          phoneNumber,
          // Only an email the provider has verified becomes the account's (it counts as verified here).
          email: (identity.emailVerified && identity.email) || null,
          fullName:
            identity.fullName?.trim() ||
            (identity.email
              ? identity.email.split('@')[0].replace(/[._-]+/g, ' ').trim()
              : 'Gadgets Bidding User'),
          passwordHash: randomPassword,
          avatarUrl: identity.avatarUrl || null,
          role: roleForAccountType(data.account_type),
          isVerified: true,
          acceptedTermsAt: new Date(),
          wallet: { create: { balance: 0, currency: 'NGN' } },
          socialAccounts: {
            create: {
              provider,
              providerUserId,
              email: identity.email || null,
            },
          },
        },
      });
    }

    // Same account checks as password sign-in (suspended, closed store, wrong app side…).
    await assertCanSignIn(user, data.account_type);
    return user;
  });
}

/* ------------------------------------------------------------------ */
/* Email-first buyer sign-up                                           */
/* 1. startEmailSignup   → emails a 6-digit code, returns verification_id */
/* 2. verifyEmailSignup  → checks the code                              */
/* 3. completeEmailSignup → creates the account and signs the user in   */
/* ------------------------------------------------------------------ */

// Pre-account checks: type 'email' with no user attached (the DB only allows phone | email | kyc).
const SIGNUP_EMAIL = 'email';
/** Password reset rows (type 'email'); user-less ones are stand-ins for unknown emails. */
const RESET_TARGET = 'password_reset';
/** After the code is confirmed, the user has this long to finish the remaining steps. */
const SIGNUP_COMPLETE_WINDOW_MINUTES = 60;
export const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

const normalizeEmail = (email: string) => email.trim().toLowerCase();

const emailTaken = async (email: string) =>
  !!(await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true },
  }));

/**
 * Buyer (and seller) sign-up, step 1. The answer is the same whether or not the email has an account,
 * so nobody can probe for accounts: a taken email gets a row with no code (every guess is wrong, like
 * a password reset for an unknown email) and the inbox gets a note saying to log in instead.
 */
export const startEmailSignup = async (
  rawEmail: string,
  /** Picks the email's words: a buyer's or a seller's sign-up. */
  purpose: 'signup' | 'seller_signup' = 'signup'
): Promise<{ verification_id: string; email: string; expires_in: number }> => {
  const email = normalizeEmail(rawEmail);
  return issueSignupCode(email, { taken: await emailTaken(email), purpose });
};

/**
 * Email a 6-digit code to confirm an address before an account is made for it. The caller decides
 * who may use the address (sign-up: nobody has it; store staff: they were invited with it).
 * Confirm with verifyEmailSignup / resendEmailSignup.
 */
export const issueSignupCode = async (
  email: string,
  /** taken: the email already has an account, so no code is made; the inbox is told to log in. */
  opts: { taken?: boolean; purpose?: 'signup' | 'seller_signup' | 'staff_join' } = {}
): Promise<{ verification_id: string; email: string; expires_in: number }> => {
  await takeCodeSend('signup', { email });
  const otp = opts.taken ? null : generateOTP();
  const verification = await prisma.userVerification.create({
    data: {
      verificationType: SIGNUP_EMAIL,
      verificationCode: otp,
      target: email,
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });

  if (!otp) {
    sendAccountExistsEmail(email).catch(err => logger.error('Failed to send account-exists email:', err));
  } else {
    sendOTPEmail(email, otp, opts.purpose ?? 'signup').catch(err => logger.error('Failed to send sign-up email code:', err));
    if (config.nodeEnv === 'development') {
      logger.info(`[DEV] Sign-up code for ${email}: ${otp}`);
    }
  }

  return {
    verification_id: verification.id,
    email,
    expires_in: config.otpExpiryMinutes * 60,
  };
};

const findSignupVerification = async (verification_id: string) => {
  const v = await prisma.userVerification.findFirst({
    // Password resets for unknown emails are also user-less rows (see startPasswordReset): not sign-ups.
    where: {
      id: verification_id,
      verificationType: SIGNUP_EMAIL,
      userId: null,
      AND: [{ NOT: { target: RESET_TARGET } }, { NOT: { target: { startsWith: RESET_STAND_IN_PREFIX } } }],
    },
  });
  if (!v || !v.target) throw new Error('This sign-up has expired. Start again.');
  return v;
};

export const verifyEmailSignup = async (data: {
  verification_id: string;
  otp: string;
}): Promise<{ verification_id: string; email: string }> => {
  const v = await findSignupVerification(data.verification_id);
  if (v.isVerified) return { verification_id: v.id, email: v.target! };
  if (!v.expiresAt || isOTPExpired(v.expiresAt)) {
    throw new Error('That code has expired. Send a new one.');
  }
  if (!(await checkRowCode(v.id, data.otp))) {
    throw new Error("That code isn't right. Check it and try again.");
  }

  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + SIGNUP_COMPLETE_WINDOW_MINUTES);
  await prisma.userVerification.update({
    where: { id: v.id },
    data: { isVerified: true, expiresAt },
  });
  return { verification_id: v.id, email: v.target! };
};

export const resendEmailSignup = async (verification_id: string) => {
  const v = await findSignupVerification(verification_id);
  if (v.isVerified) throw new Error('This email is already confirmed.');
  await takeCodeSend('signup', { email: v.target! });
  // A stand-in (the email had an account when sign-up started) never gets a code: same answer, the note again.
  const otp = v.verificationCode === null ? null : generateOTP();
  // A new code gets a fresh 5 guesses.
  await prisma.userVerification.update({
    where: { id: v.id },
    data: { verificationCode: otp, attempts: 0, expiresAt: getOTPExpiry(config.otpExpiryMinutes) },
  });
  if (!otp) {
    sendAccountExistsEmail(v.target!).catch(err => logger.error('Failed to send account-exists email:', err));
  } else {
    sendOTPEmail(v.target!, otp, 'signup').catch(err => logger.error('Failed to resend sign-up email code:', err));
    if (config.nodeEnv === 'development') {
      logger.info(`[DEV] Sign-up code for ${v.target}: ${otp}`);
    }
  }
  return { verification_id: v.id, expires_in: config.otpExpiryMinutes * 60 };
};

export const isUsernameAvailable = async (raw: string): Promise<boolean> => {
  const username = raw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) return false;
  const existing = await prisma.user.findUnique({ where: { username }, select: { id: true } });
  return !existing;
};

export const completeEmailSignup = async (data: {
  verification_id: string;
  password: string;
  first_name: string;
  last_name: string;
  username: string;
  interests?: { categories?: string[]; budget?: string };
  accepted_terms: boolean;
}): Promise<AuthTokens> => {
  if (data.accepted_terms !== true) {
    throw new Error('You must accept the Terms of Service and Privacy Policy to create an account');
  }
  const username = data.username.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error('Usernames are 3–20 letters, numbers or _');
  }

  return prisma.$transaction(async tx => {
    const v = await tx.userVerification.findFirst({
      where: { id: data.verification_id, verificationType: SIGNUP_EMAIL, userId: null },
    });
    if (!v || !v.target || !v.isVerified) {
      throw new Error('Confirm your email before creating your account.');
    }
    if (!v.expiresAt || isOTPExpired(v.expiresAt)) {
      throw new Error('This sign-up has expired. Start again.');
    }
    const email = v.target;

    const clash = await tx.user.findFirst({
      where: {
        OR: [{ email: { equals: email, mode: 'insensitive' } }, { username }],
      },
      select: { email: true, username: true },
    });
    if (clash?.username === username) throw new Error('That username is taken. Try another.');
    if (clash) throw new Error('An account with this email already exists. Log in instead.');

    const interests = data.interests
      ? {
          categories: (data.interests.categories ?? []).slice(0, 12).map(String),
          budget: data.interests.budget ? String(data.interests.budget) : null,
        }
      : undefined;

    const user = await tx.user.create({
      data: {
        // Phone is collected later (checkout / KYB); reserve a non-routable placeholder.
        phoneNumber: await makeSyntheticPhone(),
        email,
        username,
        fullName: `${data.first_name.trim()} ${data.last_name.trim()}`.trim(),
        passwordHash: await hashPassword(data.password),
        role: roleForAccountType('buyer'),
        isVerified: true,
        acceptedTermsAt: new Date(),
        interests,
        wallet: { create: { balance: 0, currency: 'NGN' } },
      },
      select: USER_SELECT,
    });

    // The check is spent; it can't be reused for another account.
    await tx.userVerification.delete({ where: { id: v.id } });

    const { access_token, refresh_token } = await issueTokensForUser(user, tx);
    logger.info(`User signed up with email: ${user.id}`);
    return { access_token, refresh_token, user: toPublicUser(user) } as AuthTokens;
  });
};

/** The signed-in user's public profile, fresh from the database. */
export const getPublicUser = async (userId: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: USER_SELECT });
  return user ? toPublicUser(user) : null;
};

/* ------------------------------------------------------------------ */
/* Password reset                                                      */
/* 1. startPasswordReset    → emails a 6-digit code                     */
/* 2. verifyPasswordReset   → checks the code                           */
/* 3. completePasswordReset → sets the new password, signs out sessions */
/* The response never says whether the email has an account.           */
/* ------------------------------------------------------------------ */

// Type 'email' (the DB only allows phone | email | kyc), tied to the user, target marks the purpose.
// (RESET_TARGET is defined with the sign-up constants above.)
/** After the code is confirmed, the user has this long to choose a new password. */
const RESET_COMPLETE_WINDOW_MINUTES = 15;

/**
 * A reset row. Unknown emails get a stand-in row with no user and no code, so every answer (wrong
 * code, too many wrong codes, expired, resend) is the same whether or not the email has an account.
 */
const findResetVerification = async (verification_id: string) =>
  prisma.userVerification.findFirst({
    where: {
      id: verification_id,
      verificationType: SIGNUP_EMAIL,
      // Stand-ins carry the email typed ("password_reset|<email>"), so the hourly limits treat an
      // unknown email exactly like an account.
      OR: [{ target: RESET_TARGET }, { target: { startsWith: RESET_STAND_IN_PREFIX }, userId: null }],
    },
    include: { user: { select: { id: true, email: true, role: true } } },
  });

/** Whose hourly budget a reset row uses: the account, or (a stand-in) the email typed. */
const resetOwner = (v: { userId: string | null; target: string | null }) =>
  v.userId ? { userId: v.userId } : { email: (v.target ?? '').slice(RESET_STAND_IN_PREFIX.length) };

export const startPasswordReset = async (
  rawEmail: string
): Promise<{ verification_id: string; expires_in: number }> => {
  const email = normalizeEmail(rawEmail);
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true, email: true, role: true },
  });
  const expires_in = config.otpExpiryMinutes * 60;
  if (!user?.email) {
    // Unknown email: a stand-in row with no code (nothing is sent), so nobody can probe for accounts.
    await takeCodeSend('reset', { email });
    const decoy = await prisma.userVerification.create({
      data: {
        verificationType: SIGNUP_EMAIL,
        target: `${RESET_STAND_IN_PREFIX}${email}`.slice(0, 255),
        expiresAt: getOTPExpiry(config.otpExpiryMinutes),
      },
    });
    return { verification_id: decoy.id, expires_in };
  }

  await takeCodeSend('reset', { userId: user.id });
  const otp = generateOTP();
  await prisma.userVerification.deleteMany({
    where: { userId: user.id, verificationType: SIGNUP_EMAIL, target: RESET_TARGET },
  });
  const v = await prisma.userVerification.create({
    data: {
      userId: user.id,
      verificationType: SIGNUP_EMAIL,
      verificationCode: otp,
      target: RESET_TARGET,
      expiresAt: getOTPExpiry(config.otpExpiryMinutes),
    },
  });
  sendPasswordResetEmail(user.email, otp, { team: user.role === 'admin' }).catch(err =>
    logger.error('Failed to send reset code:', err)
  );
  if (config.nodeEnv === 'development') logger.info(`[DEV] Password reset code for ${user.email}: ${otp}`);
  return { verification_id: v.id, expires_in };
};

export const verifyPasswordReset = async (data: {
  verification_id: string;
  otp: string;
}): Promise<{ verification_id: string }> => {
  const v = await findResetVerification(data.verification_id);
  if (!v) throw new Error("That code isn't right. Check it and try again.");
  if (v.isVerified && v.user) return { verification_id: v.id };
  if (!v.expiresAt || isOTPExpired(v.expiresAt)) throw new Error('That code has expired. Send a new one.');
  // Counted before comparing; a stand-in row has no code, so it never matches.
  if (!(await checkRowCode(v.id, data.otp)) || !v.user) {
    throw new Error("That code isn't right. Check it and try again.");
  }

  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + RESET_COMPLETE_WINDOW_MINUTES);
  await prisma.userVerification.update({ where: { id: v.id }, data: { isVerified: true, expiresAt } });
  return { verification_id: v.id };
};

export const resendPasswordReset = async (verification_id: string) => {
  const expires_in = config.otpExpiryMinutes * 60;
  const v = await findResetVerification(verification_id);
  if (!v || v.isVerified) return { verification_id, expires_in };
  await takeCodeSend('reset', resetOwner(v));
  const fresh = { attempts: 0, expiresAt: getOTPExpiry(config.otpExpiryMinutes) };
  if (!v.user?.email) {
    // Stand-in for an unknown email: same answer, fresh guesses, nothing sent.
    await prisma.userVerification.update({ where: { id: v.id }, data: fresh });
    return { verification_id: v.id, expires_in };
  }
  const otp = generateOTP();
  // A new code gets a fresh 5 guesses.
  await prisma.userVerification.update({ where: { id: v.id }, data: { verificationCode: otp, ...fresh } });
  sendPasswordResetEmail(v.user.email, otp, { team: v.user.role === 'admin' }).catch(err =>
    logger.error('Failed to resend reset code:', err)
  );
  if (config.nodeEnv === 'development') logger.info(`[DEV] Password reset code for ${v.user.email}: ${otp}`);
  return { verification_id: v.id, expires_in };
};

export const completePasswordReset = async (data: {
  verification_id: string;
  password: string;
}): Promise<{ email: string }> => {
  const v = await findResetVerification(data.verification_id);
  if (!v?.user || !v.isVerified) throw new Error('Confirm the code we emailed you first.');
  if (!v.expiresAt || isOTPExpired(v.expiresAt)) throw new Error('This reset has expired. Start again.');

  const passwordHash = await hashPassword(data.password);
  await prisma.$transaction([
    prisma.user.update({ where: { id: v.user.id }, data: { passwordHash, updatedAt: new Date() } }),
    // A new password signs every other device out.
    prisma.refreshToken.updateMany({ where: { userId: v.user.id, isRevoked: false }, data: { isRevoked: true } }),
    prisma.userVerification.delete({ where: { id: v.id } }),
  ]);
  logger.info(`Password reset for user ${v.user.id}`);
  return { email: v.user.email! };
};

/* ------------------------------------------------------------------ */
/* Delete my account                                                   */
/* Refused while money or an order is still moving; otherwise personal */
/* data is wiped and the row kept (orders and payouts point at it).    */
/* Buyers and sellers (Profile › Privacy & your data, Store › Delete   */
/* my account) and our team for an emailed request                     */
/* (services/admin/accountDeletion.service.ts) share the checks and    */
/* the wipe below. The website's /delete-account/ page lists them.     */
/* ------------------------------------------------------------------ */

/** Why an account can't go yet: said to them (`you`) and to our team (`they`). */
export type DeletionBlocker = { key: string; you: string; they: string };

/** The first thing still moving on this account, or null when it can be deleted. */
export const accountDeletionBlocker = async (userId: string, walletBalance: number): Promise<DeletionBlocker | null> => {
  const [unpaid, inFlight, saleUnpaid, saleInFlight, payoutOwed, openDisputes, liveBids, liveListings] = await Promise.all([
    prisma.order.count({
      where: { buyerId: userId, paymentStatus: 'pending', NOT: { fulfillmentStatus: 'cancelled' } },
    }),
    prisma.order.count({
      where: {
        buyerId: userId,
        paymentStatus: 'paid',
        OR: [
          { fulfillmentStatus: { notIn: ['delivered', 'cancelled'] } },
          { fulfillmentStatus: 'delivered', buyerConfirmedAt: null },
        ],
      },
    }),
    // A seller's sale the buyer hasn't paid for yet.
    prisma.order.count({
      where: { sellerId: userId, paymentStatus: 'pending', NOT: { fulfillmentStatus: 'cancelled' } },
    }),
    // A sale on its way, delivered but not confirmed, or being returned (same as closing the store).
    prisma.order.count({
      where: {
        sellerId: userId,
        paymentStatus: 'paid',
        NOT: { fulfillmentStatus: 'cancelled' },
        buyerConfirmedAt: null,
        OR: [{ payoutStatus: null }, { payoutStatus: { notIn: ['ready', 'sending', 'held', 'paid'] } }],
      },
    }),
    // Money still owed to the seller: the payout account is wiped with the account, so it's paid first.
    prisma.order.count({ where: { sellerId: userId, payoutStatus: { in: ['ready', 'sending', 'held'] } } }),
    prisma.dispute.count({
      where: {
        status: { in: ['open', 'investigating'] },
        OR: [{ raisedBy: userId }, { order: { OR: [{ buyerId: userId }, { sellerId: userId }] } }],
      },
    }),
    // Any bid on a live auction still has ₦1,000 held in the wallet; it must be released first.
    prisma.bid.count({ where: { bidderId: userId, auction: { status: { in: ['active', 'scheduled'] } } } }),
    prisma.auction.count({ where: { sellerId: userId, status: { in: ['active', 'scheduled'] } } }),
  ]);

  if (unpaid) {
    return {
      key: 'unpaid_order',
      you: 'You have an order waiting for payment. Pay for it or let it lapse first.',
      they: 'They have an order waiting for payment.',
    };
  }
  if (saleUnpaid) {
    return {
      key: 'unpaid_sale',
      you: 'A buyer still has to pay for one of your sales. You can delete your account once it’s paid or lapses.',
      they: 'A buyer still has to pay for one of their sales.',
    };
  }
  if (inFlight || saleInFlight) {
    return {
      key: 'order_in_progress',
      you: "You have an order that isn't finished yet. You can delete your account once it's done.",
      they: 'They have an order that isn’t finished yet.',
    };
  }
  if (openDisputes) {
    return {
      key: 'open_case',
      you: "You have a problem report that's still open. We'll need to close it first.",
      they: 'They have a case that’s still open.',
    };
  }
  if (liveBids) {
    return {
      key: 'live_bid',
      you: "You've bid on an auction that's still live. You can delete your account after it ends.",
      they: 'They’ve bid on an auction that’s still live.',
    };
  }
  if (liveListings) {
    return {
      key: 'live_listing',
      you: 'You have a listing that is live or coming up. End it first.',
      they: 'They have a listing that’s live or coming up.',
    };
  }
  if (payoutOwed) {
    return {
      key: 'payout_owed',
      you: 'Money from a sale is still waiting to be paid to you. You can delete your account after it’s paid.',
      they: 'Money from one of their sales is still waiting to be paid out.',
    };
  }
  if (walletBalance > 0) {
    const amount = `₦${Math.round(walletBalance).toLocaleString('en-NG')}`;
    return {
      key: 'wallet_balance',
      you: `Withdraw the ${amount} in your wallet first.`,
      they: `They still have ${amount} in their wallet. They need to withdraw it first.`,
    };
  }
  return null;
};

/** One account's personal data, wiped in the caller's transaction; the row stays (records point at it). */
const wipeAccountOps = async (userId: string, now: Date) => {
  const phone = await makeSyntheticPhone();
  const passwordHash = await hashPassword(randomUUID());
  return [
    prisma.user.update({
      where: { id: userId },
      data: {
        fullName: 'Deleted user',
        businessName: null,
        cacNumber: null,
        payoutBankCode: null,
        payoutBankName: null,
        payoutAccountNumber: null,
        payoutAccountName: null,
        payoutAccountAddedAt: null,
        email: null,
        username: null,
        phoneNumber: phone,
        passwordHash,
        avatarUrl: null,
        notificationPrefs: Prisma.DbNull,
        interests: Prisma.DbNull,
        twoFactorEnabled: false,
        twoFactorMethod: null,
        totpSecret: null,
        twoFactorPhone: null,
        personalisedPicks: true,
        usageStats: true,
        isActive: false,
        deletedAt: now,
        updatedAt: now,
      },
    }),
    prisma.refreshToken.updateMany({ where: { userId }, data: { isRevoked: true } }),
    prisma.pushToken.deleteMany({ where: { userId } }),
    prisma.savedCard.deleteMany({ where: { userId } }),
    prisma.savedSearch.deleteMany({ where: { userId } }),
    prisma.watch.deleteMany({ where: { userId } }),
    prisma.autoBid.deleteMany({ where: { userId } }),
    prisma.userAddress.deleteMany({ where: { userId } }),
    prisma.socialAccount.deleteMany({ where: { userId } }),
    prisma.twoFactorBackupCode.deleteMany({ where: { userId } }),
    prisma.userVerification.deleteMany({ where: { userId } }),
    forgetTrustedDevices(userId),
    // A pending "Download my data" request holds the old email; nothing is left to send.
    prisma.dataRequest.deleteMany({ where: { userId } }),
  ];
};

/**
 * Wipes the account's personal data and keeps the row (orders, payouts and cases point at it).
 * A seller's store goes with it (owner, 2026-12-02): listings waiting for our check are withdrawn,
 * followers lose the store, verification documents are deleted, and store staff are taken off the
 * team with their staff accounts deleted too (they exist only to work for this store).
 */
export const eraseAccount = async (
  userId: string
): Promise<{ staff_removed: number; staff_accounts_deleted: number; listings_withdrawn: number }> => {
  // A seller's verification documents are private: they go with the account.
  const application = await prisma.sellerApplication.findUnique({ where: { userId }, select: { documents: true } });
  const documentFiles = Object.values((application?.documents ?? {}) as Record<string, { file?: string }>)
    .map(d => d?.file)
    .filter((f): f is string => !!f);
  const staff = await prisma.storeStaff.findMany({
    where: { sellerId: userId },
    select: { userId: true, user: { select: { role: true, deletedAt: true } } },
  });
  // Only real staff accounts that still exist (never a buyer or seller account by mistake).
  const staffAccounts = staff
    .filter(s => s.userId && s.user?.role === 'staff' && !s.user.deletedAt)
    .map(s => s.userId as string);
  const now = new Date();

  const staffOps = [];
  for (const staffId of staffAccounts) staffOps.push(...(await wipeAccountOps(staffId, now)));

  const [withdrawn] = await prisma.$transaction([
    // Listings waiting for our check won't go live for a deleted store.
    prisma.gadget.updateMany({
      where: { sellerId: userId, status: 'pending' },
      data: { status: 'rejected', rejectionReason: 'The seller deleted their account.', updatedAt: now },
    }),
    ...(await wipeAccountOps(userId, now)),
    prisma.sellerApplication.deleteMany({ where: { userId } }),
    prisma.follow.deleteMany({ where: { OR: [{ followerId: userId }, { sellerId: userId }] } }),
    // Store staff: off the team (name, phone, email and ID type go with the row), accounts wiped.
    prisma.storeStaff.deleteMany({ where: { sellerId: userId } }),
    ...staffOps,
  ]);

  if (documentFiles.length) {
    const { deletePrivateFile } = await import('../seller/privateFiles.service');
    await Promise.all(documentFiles.map(f => deletePrivateFile(f)));
  }
  if (staffAccounts.length) {
    const { disconnectUser } = await import('../socket/socket.service');
    staffAccounts.forEach(staffId => {
      disconnectUser(staffId);
      recordAuditEventSafe({
        userId: staffId,
        action: 'account_deleted',
        resourceType: 'user',
        resourceId: staffId,
        changes: { by: 'store_deleted', store_id: userId },
      });
    });
  }
  return { staff_removed: staff.length, staff_accounts_deleted: staffAccounts.length, listings_withdrawn: withdrawn.count };
};

/** Needs a "Confirm it's you" token (password, plus the 2-step code when it's on). */
export const deleteAccount = async (userId: string, reauth: ReauthProof): Promise<{ deleted: true }> => {
  await requireReauth(userId, reauth, 'Update the app to delete your account.');
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, deletedAt: true, wallet: { select: { balance: true } } },
  });
  if (!user || user.deletedAt) throw new Error('Account not found');

  const blocker = await accountDeletionBlocker(userId, Number(user.wallet?.balance ?? 0));
  if (blocker) throw new Error(blocker.you);

  const erased = await eraseAccount(userId);
  recordAuditEventSafe({
    userId,
    action: 'account_deleted',
    resourceType: 'user',
    resourceId: userId,
    changes: { by: 'self', ...erased },
  });
  logger.info(`Account deleted (anonymised): ${userId}`);
  return { deleted: true };
};
