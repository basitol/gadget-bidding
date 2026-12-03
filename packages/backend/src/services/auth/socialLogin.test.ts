/**
 * Google / Apple sign-in goes through the same gate as password sign-in (ROADMAP #20): the same
 * account checks, the same 2-step challenge (same response shape), the same trusted-phone skip.
 * In-memory database, no network: the provider checks are mocked (their own tests are in
 * socialAuth.service.test.ts) and the code email/SMS senders are mocked, so nothing is sent.
 */

type Row = Record<string, any>;
type World = {
  /** social_accounts row for the signed-in Google/Apple identity. */
  link: { user: Row } | null;
  /** The account whose email matches the identity's (linked when there's no social row). */
  emailMatch: Row | null;
  /** The account /auth/login finds. */
  passwordUser: Row | null;
  trustedDeviceHashes: string[];
  suspension: { until: Date | null } | null;
  staffTeam: { seller: { storeClosedAt: Date | null } } | null;
};

let mockWorld: World;
let mockDb: ReturnType<typeof makeDb>;
const mockVerifyGoogle = jest.fn();
const mockVerifyApple = jest.fn();
const mockSendOTPEmail = jest.fn(async (..._args: unknown[]) => true);
const mockSendOTPSMS = jest.fn(async (..._args: unknown[]) => true);

// prisma.x reads the current test's in-memory db.
jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_target, key) => (mockDb as any)?.[key] }),
}));
jest.mock('./socialAuth.service', () => ({
  ...jest.requireActual('./socialAuth.service'),
  verifyGoogleIdToken: (token: string) => mockVerifyGoogle(token),
  verifyAppleIdToken: (token: string) => mockVerifyApple(token),
}));
jest.mock('../notification/email.service', () => ({
  sendOTPEmail: (...args: unknown[]) => mockSendOTPEmail(...args),
  sendPasswordResetEmail: async () => true,
}));
jest.mock('../notification/sms.service', () => ({
  sendOTPSMS: (...args: unknown[]) => mockSendOTPSMS(...args),
}));
jest.mock('../../utils/password', () => ({
  hashPassword: async () => 'hashed-random-password',
  comparePassword: async () => true,
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import type { Request, Response } from 'express';
import { AccountPausedError, SocialLinkRefusedError, loginUser, socialLogin } from './auth.service';
import { SocialSignInUnavailableError } from './socialAuth.service';
import { hashDeviceId } from './trustedDevices';
import { writeTotpStore } from './totp';
import * as authController from '../../api/controllers/auth.controller';

const VERIFICATION_ID = '6f1c2b8e-4b7a-4f7e-9d38-2a8a1c0f5e11';
const DEVICE_ID = 'device-install-id-1234';
const IDENTITY = {
  provider: 'google' as const,
  providerUserId: 'google-user-1',
  email: 'ada@example.com',
  emailVerified: true,
  fullName: 'Ada Obi',
};

const userRow = (over: Row = {}): Row => ({
  id: 'user-1',
  phoneNumber: '+2348030000001',
  email: 'ada@example.com',
  username: null,
  passwordHash: 'hash',
  fullName: 'Ada Obi',
  avatarUrl: null,
  role: 'bidder',
  isVerified: true,
  isActive: true,
  storeClosedAt: null,
  teamRemovedAt: null,
  twoFactorEnabled: false,
  twoFactorMethod: null,
  totpSecret: null,
  twoFactorPhone: null,
  businessName: null,
  cacNumber: null,
  sellerKybStatus: null,
  sellerKybRejectionReason: null,
  createdAt: new Date('2026-11-01T10:00:00Z'),
  updatedAt: new Date('2026-11-01T10:00:00Z'),
  ...over,
});

function makeDb(world: World) {
  // The social sign-in transaction: find the link, link by email, or create the account.
  const tx = {
    socialAccount: {
      findUnique: jest.fn(async () => world.link),
      create: jest.fn(async ({ data }: { data: Row }) => ({ id: 'link-new', ...data })),
    },
    user: {
      findFirst: jest.fn(async () => world.emailMatch),
      create: jest.fn(async ({ data }: { data: Row }) =>
        userRow({ id: 'user-new', phoneNumber: data.phoneNumber, email: data.email, fullName: data.fullName, role: data.role })
      ),
    },
  };
  const db = {
    tx,
    /** Set when the transaction's callback threw, i.e. Postgres would roll it back. */
    rolledBack: false,
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => {
      try {
        return await fn(tx);
      } catch (error) {
        db.rolledBack = true;
        throw error;
      }
    }),
    socialAccount: { findUnique: jest.fn(async () => world.link) },
    user: {
      findFirst: jest.fn(async () => world.passwordUser),
      findUnique: jest.fn(async () => null),
    },
    userVerification: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: Row }) => ({ id: VERIFICATION_ID, ...data })),
    },
    refreshToken: { create: jest.fn(async ({ data }: { data: Row }) => data) },
    trustedDevice: {
      findUnique: jest.fn(async ({ where }: any) =>
        world.trustedDeviceHashes.includes(where.userId_deviceHash.deviceHash) ? { id: 'td-1' } : null
      ),
      update: jest.fn(async () => ({})),
    },
    accountRestriction: { findFirst: jest.fn(async () => world.suspension) },
    storeStaff: { findUnique: jest.fn(async () => world.staffTeam) },
    auditLog: { findFirst: jest.fn(async () => null) },
    // Per-account code limits (accountLimits.ts): always room here; their own tests are in authCodes.test.ts.
    $queryRaw: jest.fn(async () => [{ hits: 1, window_ends_at: new Date(Date.now() + 3_600_000) }]),
    authLimit: { findUnique: jest.fn(async () => null), deleteMany: jest.fn(async () => ({ count: 0 })) },
  };
  return db;
}

const setup = (over: Partial<World> = {}) => {
  mockWorld = {
    link: null,
    emailMatch: null,
    passwordUser: null,
    trustedDeviceHashes: [],
    suspension: null,
    staffTeam: null,
    ...over,
  };
  mockDb = makeDb(mockWorld);
  return mockDb;
};

beforeEach(() => {
  mockVerifyGoogle.mockResolvedValue(IDENTITY);
  mockVerifyApple.mockResolvedValue({ ...IDENTITY, provider: 'apple', providerUserId: 'apple-user-1' });
});

const googleSignIn = (over: Row = {}) =>
  socialLogin({ provider: 'google', id_token: 'google-id-token', account_type: 'buyer', ...over } as any);

const passwordSignIn = (over: Row = {}) =>
  loginUser({ identifier: 'ada@example.com', password: 'right-password', account_type: 'buyer', ...over } as any);

/** What a sign-in came back with, comparable across password and social. */
const outcome = async (attempt: Promise<any>): Promise<string> => {
  try {
    const result = await attempt;
    if (result?.two_factor_required) return `code:${result.method}`;
    if (result?.access_token && result?.refresh_token && result?.user) return 'tokens';
    return `unexpected:${JSON.stringify(result)}`;
  } catch (error) {
    return `refused:${(error as Error).message}`;
  }
};

const expectNoTokens = () => expect(mockDb.refreshToken.create).not.toHaveBeenCalled();

describe('same gate as password sign-in', () => {
  const totpSecret = writeTotpStore({ s: 'JBSWY3DPEHPK3PXP' });
  const accounts: Array<[string, Row, Partial<World>, string]> = [
    ['no 2-step', {}, {}, 'tokens'],
    ['2-step by email', { twoFactorEnabled: true, twoFactorMethod: 'email' }, {}, 'code:email'],
    ['2-step from before methods existed', { twoFactorEnabled: true, twoFactorMethod: null }, {}, 'code:email'],
    ['2-step by authenticator app', { twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret }, {}, 'code:totp'],
    ['2-step by text', { twoFactorEnabled: true, twoFactorMethod: 'sms', twoFactorPhone: '+2348031234521' }, {}, 'code:sms'],
    [
      '2-step on a trusted phone',
      { twoFactorEnabled: true, twoFactorMethod: 'email' },
      { trustedDeviceHashes: [hashDeviceId(DEVICE_ID)] },
      'tokens',
    ],
    [
      'suspended',
      { isActive: false },
      { suspension: { until: new Date('2026-12-24T12:00:00Z') } },
      'refused:Your account is suspended until Dec 24. Check your email for why, or reply to it to appeal.',
    ],
    ['deactivated', { isActive: false }, {}, 'refused:Account has been deactivated. Please contact support'],
    ['unverified', { isVerified: false }, {}, 'refused:Please verify your account first'],
    [
      'a seller account on the buyer side',
      { role: 'seller' },
      {},
      'refused:This account is registered as a seller. Please use the seller login.',
    ],
  ];

  it.each(accounts)('%s: social sign-in ends like password sign-in', async (_name, over, world, expected) => {
    const user = userRow(over);

    setup({ ...world, passwordUser: user });
    const viaPassword = await outcome(passwordSignIn({ device_id: DEVICE_ID }));

    setup({ ...world, link: { user } });
    const viaGoogle = await outcome(googleSignIn({ device_id: DEVICE_ID }));

    setup({ ...world, link: { user } });
    const viaApple = await outcome(socialLogin({ provider: 'apple', id_token: 't', account_type: 'buyer', device_id: DEVICE_ID }));

    expect(viaPassword).toBe(expected);
    expect(viaGoogle).toBe(expected);
    expect(viaApple).toBe(expected);
  });

  it.each<[string, Row, Partial<World>, string]>([
    [
      'store closed',
      { role: 'seller', storeClosedAt: new Date('2026-11-20T10:00:00Z') },
      {},
      'refused:This store is closed. Contact us to reopen it.',
    ],
    [
      'staff taken off the team',
      { role: 'staff' },
      { staffTeam: null },
      "refused:You're no longer on a store team. Ask the store owner to add you again.",
    ],
  ])('%s (seller side): social sign-in ends like password sign-in', async (_name, over, world, expected) => {
    const user = userRow(over);
    setup({ ...world, passwordUser: user });
    const viaPassword = await outcome(passwordSignIn({ account_type: 'seller' }));
    setup({ ...world, link: { user } });
    const viaGoogle = await outcome(googleSignIn({ account_type: 'seller' }));
    expect(viaPassword).toBe(expected);
    expect(viaGoogle).toBe(expected);
  });

  it('a paused team member gets the same AccountPausedError either way', async () => {
    const admin = userRow({ role: 'admin', isActive: false });
    setup({ passwordUser: admin });
    await expect(passwordSignIn({ account_type: undefined })).rejects.toBeInstanceOf(AccountPausedError);
    setup({ link: { user: admin } });
    await expect(googleSignIn({ account_type: undefined })).rejects.toBeInstanceOf(AccountPausedError);
    expectNoTokens();
  });

  it('a team member taken off the team is refused either way', async () => {
    const admin = userRow({ role: 'admin', teamRemovedAt: new Date('2026-11-20T10:00:00Z') });
    const expected = "refused:You're no longer on the Gadgets Bidding team. Ask a Super admin to invite you again.";
    setup({ passwordUser: admin });
    expect(await outcome(passwordSignIn({ account_type: undefined }))).toBe(expected);
    setup({ link: { user: admin } });
    expect(await outcome(googleSignIn({ account_type: undefined }))).toBe(expected);
  });
});

describe('2-step account signing in with Google', () => {
  const twoStep = () => userRow({ twoFactorEnabled: true, twoFactorMethod: 'email' });

  it('gets the same challenge as password sign-in, and no tokens', async () => {
    setup({ link: { user: twoStep() } });
    const result = await googleSignIn({ device_id: DEVICE_ID, device_label: 'iOS 18.2' });

    expect(result).toEqual({
      two_factor_required: true,
      method: 'email',
      verification_id: VERIFICATION_ID,
      email_hint: 'ad•@example.com',
    });
    expectNoTokens();
    // The code went by email (mocked) and the challenge remembers this phone, so passing trusts it.
    expect(mockSendOTPEmail).toHaveBeenCalledWith('ada@example.com', expect.stringMatching(/^\d{6}$/), 'signin');
    expect(mockDb.userVerification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        verificationType: 'email',
        target: `login|email|${hashDeviceId(DEVICE_ID)}|iOS 18.2`,
      }),
    });

    setup({ passwordUser: twoStep() });
    const viaPassword = await passwordSignIn({ device_id: DEVICE_ID, device_label: 'iOS 18.2' });
    expect(Object.keys(viaPassword).sort()).toEqual(Object.keys(result).sort());
  });

  it('asks every time when the app sends no device id', async () => {
    setup({ link: { user: twoStep() }, trustedDeviceHashes: [hashDeviceId(DEVICE_ID)] });
    expect(await outcome(googleSignIn())).toBe('code:email');
    expect(mockDb.trustedDevice.findUnique).not.toHaveBeenCalled();
  });

  it('on a phone that already passed 2-step: signed in without a code, like password sign-in', async () => {
    setup({ link: { user: twoStep() }, trustedDeviceHashes: [hashDeviceId(DEVICE_ID)] });
    const result: any = await googleSignIn({ device_id: DEVICE_ID, client: { ip: '203.0.113.9', user_agent: 'GadgetBid/1.0' } });

    expect(result.access_token).toEqual(expect.any(String));
    expect(result.user).toMatchObject({ id: 'user-1', two_factor_enabled: true });
    expect(mockDb.userVerification.create).not.toHaveBeenCalled();
    expect(mockSendOTPEmail).not.toHaveBeenCalled();
    expect(mockDb.refreshToken.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'user-1', deviceInfo: { ip: '203.0.113.9', user_agent: 'GadgetBid/1.0' } }),
    });
  });

  it('a texted code goes to the 2-step phone, with a hint', async () => {
    setup({ link: { user: userRow({ twoFactorEnabled: true, twoFactorMethod: 'sms', twoFactorPhone: '+2348031234521' }) } });
    const result: any = await googleSignIn();
    expect(result).toMatchObject({ two_factor_required: true, method: 'sms', phone_hint: '0803 ••• 4521' });
    expect(mockSendOTPSMS).toHaveBeenCalledWith('+2348031234521', expect.stringMatching(/^\d{6}$/));
    expectNoTokens();
  });
});

describe('linking by email: only when both sides verified the email', () => {
  it('a 2-step account found by email is linked, then asked for the code', async () => {
    setup({ emailMatch: userRow({ id: 'user-email', twoFactorEnabled: true, twoFactorMethod: 'email' }) });
    const result: any = await googleSignIn({ device_id: DEVICE_ID });

    expect(mockDb.tx.socialAccount.create).toHaveBeenCalledWith({
      data: { userId: 'user-email', provider: 'google', providerUserId: 'google-user-1', email: 'ada@example.com' },
    });
    expect(result).toMatchObject({ two_factor_required: true, method: 'email', verification_id: VERIFICATION_ID });
    expectNoTokens();
  });

  it('a refused account found by email is refused, and the link rolls back with the transaction', async () => {
    setup({
      emailMatch: userRow({ id: 'user-email', isActive: false }),
      suspension: { until: null },
    });
    expect(await outcome(googleSignIn())).toBe(
      'refused:Your account is suspended. Check your email for why, or reply to it to appeal.'
    );
    expect(mockDb.tx.socialAccount.create).toHaveBeenCalled();
    expect(mockDb.rolledBack).toBe(true);
    expectNoTokens();
  });

  it('Google says the email is not verified: refused, nothing linked, told to link in Settings', async () => {
    setup({ emailMatch: userRow({ id: 'user-email' }) });
    mockVerifyGoogle.mockResolvedValueOnce({ ...IDENTITY, emailVerified: false });
    const attempt = googleSignIn();
    await expect(attempt).rejects.toBeInstanceOf(SocialLinkRefusedError);
    await expect(attempt).rejects.toThrow(
      "There's already an account with this email. Log in with your password, then link Google in Settings › Password & security."
    );
    expect(mockDb.tx.socialAccount.create).not.toHaveBeenCalled();
    expect(mockDb.tx.user.create).not.toHaveBeenCalled();
    expectNoTokens();
  });

  it('our account never verified its email: refused the same way (Apple too)', async () => {
    setup({ emailMatch: userRow({ id: 'user-email', isVerified: false }) });
    expect(await outcome(googleSignIn())).toMatch(/^refused:There's already an account with this email\. .*link Google in Settings/);
    setup({ emailMatch: userRow({ id: 'user-email', isVerified: false }) });
    expect(await outcome(socialLogin({ provider: 'apple', id_token: 't', account_type: 'buyer' } as any))).toMatch(
      /link Apple in Settings/
    );
    expect(mockDb.tx.socialAccount.create).not.toHaveBeenCalled();
    expectNoTokens();
  });

  it('on the seller side the message points at Store › 2-step sign-in (where sellers link it)', async () => {
    setup({ emailMatch: userRow({ id: 'user-email', role: 'seller', isVerified: false }) });
    expect(await outcome(googleSignIn({ account_type: 'seller' }))).toMatch(/link Google in Store › 2-step sign-in\.$/);
  });

  it('a new account only keeps an email the provider verified', async () => {
    setup();
    mockVerifyApple.mockResolvedValueOnce({ ...IDENTITY, provider: 'apple', providerUserId: 'apple-2', emailVerified: false });
    await socialLogin({ provider: 'apple', id_token: 't', account_type: 'buyer', accepted_terms: true } as any);
    // No account had that email, but an unverified one doesn't become this account's email.
    expect(mockDb.tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ email: null }) });
  });

  it('a new Google user is created and signed in (no 2-step yet)', async () => {
    setup();
    const result: any = await googleSignIn({ accepted_terms: true });
    expect(mockDb.tx.user.create).toHaveBeenCalled();
    expect(result.access_token).toEqual(expect.any(String));
    expect(result.user).toMatchObject({ id: 'user-new', role: 'bidder' });
  });
});

describe('two sign-ins racing to create the same link (P2002)', () => {
  it('the loser goes through the same gate: a 2-step account still gets a challenge', async () => {
    const db = setup({ link: { user: userRow({ twoFactorEnabled: true, twoFactorMethod: 'email' }) } });
    db.$transaction.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));

    expect(await outcome(googleSignIn())).toBe('code:email');
    expectNoTokens();
  });

  it('the loser is refused when the account is suspended', async () => {
    const db = setup({ link: { user: userRow({ isActive: false }) }, suspension: { until: null } });
    db.$transaction.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));

    expect(await outcome(googleSignIn())).toMatch(/^refused:Your account is suspended/);
    expectNoTokens();
  });
});

describe('POST /auth/social responses', () => {
  const call = async (body: Row) => {
    const res: any = { statusCode: 200, body: undefined };
    res.status = jest.fn((code: number) => ((res.statusCode = code), res));
    res.json = jest.fn((payload: unknown) => ((res.body = payload), res));
    const req = { body, ip: '203.0.113.9', socket: {}, get: () => 'GadgetBid/1.0' } as unknown as Request;
    await authController.socialLogin(req, res as Response);
    return res as { statusCode: number; body: any };
  };

  it('503 with a plain message when Google sign-in has no client IDs', async () => {
    setup();
    mockVerifyGoogle.mockRejectedValueOnce(new SocialSignInUnavailableError('google'));
    const res = await call({ provider: 'google', id_token: 't', account_type: 'buyer' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      success: false,
      error: "Google sign-in isn't available right now. Log in with your email instead.",
    });
  });

  it('a 2-step account gets the challenge in data, like POST /auth/login', async () => {
    setup({ link: { user: userRow({ twoFactorEnabled: true, twoFactorMethod: 'email' }) } });
    const res = await call({ provider: 'google', id_token: 't', account_type: 'buyer', device_id: DEVICE_ID });
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ two_factor_required: true, method: 'email', verification_id: VERIFICATION_ID });
    expect(res.body.data.access_token).toBeUndefined();
  });

  it('a paused team member gets 403 ADMIN_PAUSED, like POST /auth/login', async () => {
    setup({ link: { user: userRow({ role: 'admin', isActive: false }) } });
    const res = await call({ provider: 'google', id_token: 't' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'ADMIN_PAUSED' });
  });

  it('an account with this email that can’t be joined: 409 LINK_IN_SETTINGS with the plain message', async () => {
    setup({ emailMatch: userRow({ id: 'user-email', isVerified: false }) });
    const res = await call({ provider: 'google', id_token: 't', account_type: 'buyer' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'LINK_IN_SETTINGS' });
    expect(res.body.error).toMatch(/Log in with your password, then link Google in Settings/);
  });

  it('a bad token is still a 401', async () => {
    setup();
    mockVerifyGoogle.mockRejectedValueOnce(new Error('Google token issued for an unknown client'));
    const res = await call({ provider: 'google', id_token: 't', account_type: 'buyer' });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe('Google token issued for an unknown client');
  });
});
