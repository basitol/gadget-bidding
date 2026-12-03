/**
 * Sign-in hardening before launch (2026-12-02), on top of #21/#22 (authCodes.test.ts):
 *
 *   1. An email, phone or 2-step change signs every other session out (this one stays).
 *   2. "Confirm it's you": 5 wrong passwords in 15 minutes lock it for that account for 15 minutes.
 *   3. Per-account caps across codes: 30 guesses and 10 codes sent an hour, per purpose.
 *   5. Access tokens: 15 minutes for the team, an hour for the apps (capped whatever the env says).
 *   6. resend-otp, register and sign-up (buyer and seller) answer the same whether or not the account exists.
 *   7. Phone numbers: Nigerian mobiles, +999 test numbers outside production only, nothing else texted.
 *   Owner's rules: Google/Apple linking while signed in, admin "Reset 2-step" for sellers, payout
 *   account changes behind "Confirm it's you".
 *
 * Same in-memory database as authCodes.test.ts (the counting statements are simulated row by row).
 * Nothing is sent: email/SMS senders are mocked and record what would go out.
 */
import { createHash, randomUUID } from 'crypto';

type Row = Record<string, any>;

const mockSent: Array<{ to: string; code?: string; via: 'email' | 'sms'; kind: string }> = [];
let mockDb: any;
const mockListBanks = jest.fn();
const mockResolve = jest.fn();
const mockVerifyGoogle = jest.fn();
const mockAudit = jest.fn();

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_target, key) => mockDb?.[key] }),
}));
jest.mock('../notification/email.service', () => ({
  sendOTPEmail: async (to: string, code: string) => {
    mockSent.push({ to, code, via: 'email', kind: 'code' });
    return true;
  },
  sendPasswordResetEmail: async (to: string, code: string) => {
    mockSent.push({ to, code, via: 'email', kind: 'reset' });
    return true;
  },
  sendAccountExistsEmail: async (to: string) => {
    mockSent.push({ to, via: 'email', kind: 'account_exists' });
    return true;
  },
  sendTwoStepResetEmail: async (to: string) => {
    mockSent.push({ to, via: 'email', kind: 'two_step_reset' });
    return true;
  },
  sendEmail: async () => true,
  sendRendered: async () => true,
  sendTeamRoleChangedEmail: async () => true,
  sendTeamSuspendedEmail: async () => true,
  sendTeamTwoStepResetEmail: async () => true,
  buildTeamInviteEmail: () => ({}),
  sendBuiltEmail: async () => true,
}));
jest.mock('../notification/sms.service', () => ({
  sendOTPSMS: async (to: string, code: string) => {
    mockSent.push({ to, code, via: 'sms', kind: 'code' });
    return true;
  },
}));
jest.mock('../notification/notification.service', () => ({ createNotification: async () => undefined }));
jest.mock('../audit/audit.service', () => ({
  recordAuditEvent: async (...a: unknown[]) => mockAudit(...a),
  recordAuditEventSafe: (...a: unknown[]) => mockAudit(...a),
}));
jest.mock('../../utils/password', () => ({
  hashPassword: async (pw: string) => `hash:${pw}`,
  comparePassword: async (pw: string, hash: string) => hash === `hash:${pw}`,
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../payment/paystack.service', () => ({
  listBanks: (...a: unknown[]) => mockListBanks(...a),
  resolveAccountNumber: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock('./socialAuth.service', () => ({
  ...jest.requireActual('./socialAuth.service'),
  verifyGoogleIdToken: (t: string) => mockVerifyGoogle(t),
}));

import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import config, { expiryToSeconds } from '../../config';
import {
  completeTwoFactorLogin,
  loginUser,
  registerUser,
  resendEmailSignup,
  resendOTP,
  resendPasswordReset,
  setTwoFactor,
  startEmailSignup,
  startPasswordReset,
  verifyEmailSignup,
  verifyOTP,
  verifyPasswordReset,
} from './auth.service';
import { confirmTwoFactorSetup, startTwoFactorSetup } from './twoFactor.service';
import { confirmItsYou } from './reauth.service';
import { finishContactChange, startContactChange } from '../buyer/contact.service';
import { startSellerSignup } from '../seller/sellerApplication.service';
import { setPayoutAccount } from '../seller/payoutAccount.service';
import { linkSocialAccount, listLinkedAccounts } from './socialLink.service';
import { resetSellerTwoStep } from '../admin/sellerTwoStep.service';
import { areasForRequest, checkAdminRequest } from '../admin/permissions';
import * as team from '../admin/team.service';
import { currentStep, generateTotpSecret, totpCode, writeTotpStore } from './totp';
import { generateAccessToken } from '../../utils/jwt';
import { acceptablePhone, mayText } from './phone';
import {
  CODE_GUESS_LIMIT,
  CODE_SEND_LIMIT,
  TOO_MANY_ACCOUNT_GUESSES,
  TOO_MANY_ACCOUNT_SENDS,
  TOO_MANY_PASSWORDS,
} from './accountLimits';
import { MAX_CODE_ATTEMPTS } from './codeAttempts';

/* ---------------- In-memory database ---------------- */

const isObj = (v: unknown): v is Row => !!v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return (cond as Row[]).some(w => matches(row, w));
    if (key === 'AND') return (cond as Row[]).every(w => matches(row, w));
    if (key === 'NOT') return !matches(row, cond);
    const value = row[key];
    if (isObj(cond)) {
      if ('startsWith' in cond) return typeof value === 'string' && value.startsWith(cond.startsWith);
      if ('equals' in cond) {
        return cond.mode === 'insensitive'
          ? String(value ?? '').toLowerCase() === String(cond.equals).toLowerCase()
          : value === cond.equals;
      }
      if ('in' in cond) return cond.in.includes(value);
      if ('not' in cond) return value !== cond.not;
      if ('gt' in cond) return value != null && value > cond.gt;
      if ('lt' in cond) return value != null && value < cond.lt;
      if ('provider' in cond && 'providerUserId' in cond) return row.provider === cond.provider && row.providerUserId === cond.providerUserId;
      return false;
    }
    if (key === 'provider_providerUserId') return false;
    return cond === null ? value == null : value === cond;
  });
}

const apply = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (isObj(v) && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
    else if (isObj(v) && ('create' in v || 'connect' in v)) continue;
    else row[k] = v;
  }
};

function table(defaults: () => Row = () => ({}), view: (row: Row, args: Row) => Row = row => ({ ...row })) {
  const rows: Row[] = [];
  const whereOf = (args: Row = {}) => {
    const w = args.where ?? {};
    // Compound unique: { provider_providerUserId: { provider, providerUserId } }.
    return w.provider_providerUserId ? { ...w.provider_providerUserId } : w;
  };
  const find = (args: Row = {}) => rows.find(r => matches(r, whereOf(args)));
  const create = (data: Row) => {
    const row = { id: randomUUID(), createdAt: new Date(), ...defaults(), ...data };
    rows.push(row);
    return row;
  };
  return {
    rows,
    findFirst: jest.fn(async (args: Row = {}) => (find(args) ? view(find(args)!, args) : null)),
    findUnique: jest.fn(async (args: Row = {}) => (find(args) ? view(find(args)!, args) : null)),
    findUniqueOrThrow: jest.fn(async (args: Row = {}) => {
      if (!find(args)) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      return view(find(args)!, args);
    }),
    findMany: jest.fn(async (args: Row = {}) => rows.filter(r => matches(r, whereOf(args))).map(r => view(r, args))),
    count: jest.fn(async (args: Row = {}) => rows.filter(r => matches(r, whereOf(args))).length),
    create: jest.fn(async (args: Row) => view(create(args.data), args)),
    createMany: jest.fn(async (args: Row) => ({ count: (args.data as Row[]).map(create).length })),
    update: jest.fn(async (args: Row) => {
      const row = find(args);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      apply(row, args.data);
      return view(row, args);
    }),
    updateMany: jest.fn(async (args: Row) => {
      const list = rows.filter(r => matches(r, whereOf(args)));
      list.forEach(r => apply(r, args.data));
      return { count: list.length };
    }),
    deleteMany: jest.fn(async (args: Row = {}) => {
      const gone = rows.filter(r => matches(r, whereOf(args)));
      gone.forEach(r => rows.splice(rows.indexOf(r), 1));
      return { count: gone.length };
    }),
    delete: jest.fn(async (args: Row) => {
      const row = find(args);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      rows.splice(rows.indexOf(row), 1);
      return row;
    }),
  };
}

const quietModel = () =>
  new Proxy(
    {},
    {
      get: (_t, method: string) => async () =>
        method === 'count' ? 0 : method === 'findMany' ? [] : /Many$/.test(method) ? { count: 0 } : method.startsWith('find') ? null : {},
    }
  );

function makeDb() {
  const db: Row = {};
  db.user = table(
    () => ({ isActive: true, isVerified: true, deletedAt: null, teamRemovedAt: null, storeClosedAt: null, twoFactorEnabled: false }),
    row => ({
      ...row,
      _count: { socialAccounts: db.socialAccount.rows.filter((s: Row) => s.userId === row.id).length },
      sellerApplication: row.sellerApplication ?? null,
    })
  );
  db.userVerification = table(
    () => ({ userId: null, verificationCode: null, target: null, isVerified: false, attempts: 0, expiresAt: null }),
    (row, args) => ({
      ...row,
      ...(args.include?.user ? { user: db.user.rows.find((u: Row) => u.id === row.userId) ?? null } : {}),
    })
  );
  db.socialAccount = table();
  db.twoFactorBackupCode = table(() => ({ usedAt: null }));
  db.trustedDevice = table();
  db.refreshToken = table(() => ({ isRevoked: false }));
  db.authLimit = table();
  db.$queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('INSERT INTO auth_limits')) {
      const [key, windowSec, , max, lock] = values as [string, number, number, number, number];
      const now = Date.now();
      let row = db.authLimit.rows.find((r: Row) => r.key === key);
      if (!row) {
        row = { key, hits: 1, windowEndsAt: new Date(now + windowSec * 1000) };
        db.authLimit.rows.push(row);
      } else if (row.windowEndsAt.getTime() <= now) {
        row.hits = 1;
        row.windowEndsAt = new Date(now + windowSec * 1000);
      } else if (row.hits >= max) {
        return [];
      } else {
        row.hits += 1;
        if (row.hits >= max && lock > 0) row.windowEndsAt = new Date(now + lock * 1000);
      }
      return [{ hits: row.hits, window_ends_at: row.windowEndsAt }];
    }
    if (!sql.includes('SET attempts = attempts + 1')) throw new Error(`Unexpected SQL: ${sql}`);
    const [id, max] = values as [string, number];
    const row = db.userVerification.rows.find((r: Row) => r.id === id && r.attempts < max);
    if (!row) return [];
    row.attempts += 1;
    return [
      {
        verification_code: row.verificationCode,
        attempts: row.attempts,
        user_id: row.userId ?? null,
        target: row.target ?? null,
        verification_type: row.verificationType ?? null,
      },
    ];
  });
  db.$transaction = jest.fn(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(db)));
  return new Proxy(db, { get: (t, key: string) => (key in t ? t[key] : (t[key] = quietModel())) });
}

/* ---------------- Fixtures ---------------- */

const PASSWORD = 'Right-password-1';
const SID = '11111111-2222-4333-8444-555555555555';
const future = (min = 10) => new Date(Date.now() + min * 60_000);

const addUser = (over: Row = {}): Row => {
  const row = {
    id: randomUUID(),
    phoneNumber: `+23480${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
    email: `user${mockDb.user.rows.length + 1}@example.com`,
    fullName: 'Ada Obi',
    username: null,
    passwordHash: `hash:${PASSWORD}`,
    role: 'bidder',
    isVerified: true,
    isActive: true,
    deletedAt: null,
    storeClosedAt: null,
    teamRemovedAt: null,
    twoFactorEnabled: false,
    twoFactorMethod: null,
    totpSecret: null,
    twoFactorPhone: null,
    twoFactorEnabledAt: null,
    payoutsPausedUntil: null,
    createdAt: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
    ...over,
  };
  mockDb.user.rows.push(row);
  return row;
};

/** Sessions for a user: the current one (SID) and two others. */
const sessions = (user: Row) => {
  const make = (id: string) => mockDb.refreshToken.rows.push({ id, userId: user.id, token: `rt-${id}`, isRevoked: false, expiresAt: future(60 * 24) });
  const others = [randomUUID(), randomUUID()];
  make(SID);
  others.forEach(make);
  return {
    current: () => mockDb.refreshToken.rows.find((r: Row) => r.id === SID),
    others: () => mockDb.refreshToken.rows.filter((r: Row) => others.includes(r.id)),
  };
};

const lastCode = (to: string) => [...mockSent].reverse().find(m => m.to === to && m.code)?.code ?? '';
const notThe = (code: string) => (code === '000000' ? '111111' : '000000');
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);

/** A "Confirm it's you" token (2-step off, or the emailed code when it's on). */
const tokenFor = async (user: Row, sid = SID) => {
  let r: any = await confirmItsYou(user.id, sid, { password: PASSWORD });
  while (r.code_required) r = await confirmItsYou(user.id, sid, { reauth_id: r.reauth_id, code: lastCode(user.email) });
  return { token: r.reauth_token as string, sid };
};

beforeEach(() => {
  mockDb = makeDb();
  mockSent.length = 0;
  mockAudit.mockReset();
  mockAudit.mockResolvedValue(undefined);
});

/* ================= 1. Other sessions signed out ================= */

describe('an email, phone or 2-step change signs every other session out', () => {
  it('email change: the other sessions are revoked, this one stays', async () => {
    const user = addUser();
    const s = sessions(user);
    const proof = await tokenFor(user);
    const { verification_id } = await startContactChange(user.id, 'email', 'next@example.com', proof);
    await finishContactChange(user.id, verification_id, lastCode('next@example.com'), SID);
    expect(user.email).toBe('next@example.com');
    expect(s.others().every((r: Row) => r.isRevoked)).toBe(true);
    expect(s.current().isRevoked).toBe(false);
  });

  it('phone change: the same', async () => {
    const user = addUser();
    const s = sessions(user);
    const { verification_id } = await startContactChange(user.id, 'phone', '0803 123 4567', await tokenFor(user));
    await finishContactChange(user.id, verification_id, lastCode('+2348031234567'), SID);
    expect(user.phoneNumber).toBe('+2348031234567');
    expect(s.others().every((r: Row) => r.isRevoked)).toBe(true);
    expect(s.current().isRevoked).toBe(false);
  });

  it('a wrong code changes nothing and signs nobody out', async () => {
    const user = addUser();
    const s = sessions(user);
    const { verification_id } = await startContactChange(user.id, 'email', 'next@example.com', await tokenFor(user));
    await expect(finishContactChange(user.id, verification_id, notThe(lastCode('next@example.com')), SID)).rejects.toThrow("isn't right");
    expect(s.others().some((r: Row) => r.isRevoked)).toBe(false);
  });

  it('2-step on, then off: each time the other sessions go; on again while on signs nobody out', async () => {
    const user = addUser();
    const s = sessions(user);
    await setTwoFactor(user.id, true, await tokenFor(user));
    expect(s.others().every((r: Row) => r.isRevoked)).toBe(true);
    expect(s.current().isRevoked).toBe(false);

    s.others().forEach((r: Row) => (r.isRevoked = false));
    await setTwoFactor(user.id, true, await tokenFor(user));
    expect(s.others().some((r: Row) => r.isRevoked)).toBe(false);

    await setTwoFactor(user.id, false, await tokenFor(user));
    expect(s.others().every((r: Row) => r.isRevoked)).toBe(true);
    expect(s.current().isRevoked).toBe(false);
  });

  it('a new authenticator (method change or a new phone): the other sessions go', async () => {
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    const s = sessions(user);
    const { secret } = (await startTwoFactorSetup(user.id, 'totp', await tokenFor(user))) as { secret: string };
    await confirmTwoFactorSetup(user.id, { method: 'totp', code: totpCode(secret, currentStep()) }, SID);
    expect(user.twoFactorMethod).toBe('totp');
    expect(s.others().every((r: Row) => r.isRevoked)).toBe(true);
    expect(s.current().isRevoked).toBe(false);
  });
});

/* ================= 2. Wrong passwords at "Confirm it's you" ================= */

describe('"Confirm it\'s you": 5 wrong passwords in 15 minutes lock it for that account', () => {
  const wrong = (user: Row, sid = SID) => answer(confirmItsYou(user.id, sid, { password: 'not-it' }));

  it('4 wrong, then right: through (and the count starts again)', async () => {
    const user = addUser();
    for (let i = 0; i < 4; i++) expect(await wrong(user)).toBe('That password didn’t match. Try again.');
    await expect(confirmItsYou(user.id, SID, { password: PASSWORD })).resolves.toHaveProperty('reauth_token');
    for (let i = 0; i < 4; i++) expect(await wrong(user)).toBe('That password didn’t match. Try again.');
  });

  it('the 5th wrong locks it with a plain message; the right password is refused too, from any session', async () => {
    const user = addUser();
    for (let i = 0; i < 4; i++) await wrong(user);
    expect(await wrong(user)).toBe(TOO_MANY_PASSWORDS);
    expect(await answer(confirmItsYou(user.id, SID, { password: PASSWORD }))).toBe(TOO_MANY_PASSWORDS);
    const otherSession = '22222222-2222-4333-8444-555555555555';
    expect(await answer(confirmItsYou(user.id, otherSession, { password: PASSWORD }))).toBe(TOO_MANY_PASSWORDS);
    // Another account isn't affected.
    const other = addUser();
    await expect(confirmItsYou(other.id, SID, { password: PASSWORD })).resolves.toHaveProperty('reauth_token');
  });

  it('locked for 15 minutes from the 5th wrong one, then the right password works', async () => {
    const user = addUser();
    for (let i = 0; i < 5; i++) await wrong(user);
    const lock = mockDb.authLimit.rows.find((r: Row) => r.key === `reauth_pw:${user.id}`);
    const minutes = (lock.windowEndsAt.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14.9);
    expect(minutes).toBeLessThanOrEqual(15);
    lock.windowEndsAt = new Date(Date.now() - 1000);
    await expect(confirmItsYou(user.id, SID, { password: PASSWORD })).resolves.toHaveProperty('reauth_token');
  });

  it('ten wrong passwords at once: five are compared, the rest refused', async () => {
    const user = addUser();
    const answers = await Promise.all(Array.from({ length: 10 }, () => wrong(user)));
    expect(answers.filter(a => a === 'That password didn’t match. Try again.')).toHaveLength(4);
    expect(answers.filter(a => a === TOO_MANY_PASSWORDS)).toHaveLength(6);
  });

  it('the admin "change my password" shares the same lock', async () => {
    const admin = addUser({ role: 'admin' });
    const req = (current: string) =>
      ({ user: { user_id: admin.id, sid: SID }, admin: { is_super: true }, body: {} }) as unknown as Request;
    for (let i = 0; i < 5; i++) await answer(team.changeMyPassword(req('x'), { current_password: 'not-it', new_password: 'Another-password-22' }));
    expect(await answer(team.changeMyPassword(req('x'), { current_password: PASSWORD, new_password: 'Another-password-22' }))).toBe(
      TOO_MANY_PASSWORDS
    );
    expect(await answer(confirmItsYou(admin.id, SID, { password: PASSWORD }))).toBe(TOO_MANY_PASSWORDS);
  });
});

/* ================= 3. Per-account caps across codes ================= */

describe('per-account caps across new codes', () => {
  const signIn = async (user: Row) => {
    const r: any = await loginUser({ identifier: user.email, password: PASSWORD } as any);
    return r.verification_id as string;
  };

  it('signing in again for fresh codes: 30 guesses an hour per account, then even the right code is refused', async () => {
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    let guesses = 0;
    // 6 fresh challenges × 5 wrong guesses = 30: each code still dies at 5.
    for (let round = 0; round < 6; round++) {
      const id = await signIn(user);
      for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) {
        await answer(completeTwoFactorLogin({ verification_id: id, otp: notThe(lastCode(user.email)) }));
        guesses++;
      }
    }
    expect(guesses).toBe(CODE_GUESS_LIMIT.max);
    const id = await signIn(user);
    expect(await answer(completeTwoFactorLogin({ verification_id: id, otp: lastCode(user.email) }))).toBe(TOO_MANY_ACCOUNT_GUESSES);
  });

  it('authenticator challenges are capped the same way (no code is sent, but each sign-in gave 5 fresh guesses)', async () => {
    const secret = generateTotpSecret();
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret: writeTotpStore({ s: secret }) });
    for (let round = 0; round < 6; round++) {
      const id = await signIn(user);
      for (let i = 0; i < 5; i++) await answer(completeTwoFactorLogin({ verification_id: id, otp: '000001' }));
    }
    const id = await signIn(user);
    expect(await answer(completeTwoFactorLogin({ verification_id: id, otp: totpCode(secret, currentStep()) }))).toBe(
      TOO_MANY_ACCOUNT_GUESSES
    );
  });

  it('codes sent: 10 an hour per account; the 11th sign-in code is refused', async () => {
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    for (let i = 0; i < CODE_SEND_LIMIT.max; i++) await signIn(user);
    expect(await answer(loginUser({ identifier: user.email, password: PASSWORD } as any))).toBe(TOO_MANY_ACCOUNT_SENDS);
    expect(mockSent.filter(m => m.to === user.email)).toHaveLength(CODE_SEND_LIMIT.max);
  });

  it('password reset has its own budget: using it up never blocks the real person signing in', async () => {
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    for (let i = 0; i < CODE_SEND_LIMIT.max; i++) await startPasswordReset(user.email);
    expect(await answer(startPasswordReset(user.email))).toBe(TOO_MANY_ACCOUNT_SENDS);
    const id = await signIn(user);
    await expect(completeTwoFactorLogin({ verification_id: id, otp: lastCode(user.email) })).resolves.toHaveProperty('access_token');
  });

  it('an unknown email hits exactly the same limits as a real one (resets: sends and guesses)', async () => {
    addUser({ email: 'ada@example.com' });
    const run = async (email: string) => {
      const out: string[] = [];
      for (let i = 0; i < 8; i++) {
        const started = await answer(startPasswordReset(email));
        out.push(started);
        const v = mockDb.userVerification.rows.filter((r: Row) => r.target?.startsWith('password_reset')).at(-1);
        for (let g = 0; g < 5; g++) out.push(await answer(verifyPasswordReset({ verification_id: v.id, otp: '000000' })));
      }
      return out;
    };
    const real = await run('ada@example.com');
    const unknown = await run('nobody@example.com');
    expect(unknown).toEqual(real);
    expect(real).toContain(TOO_MANY_ACCOUNT_GUESSES);
    expect(mockSent.some(m => m.to === 'nobody@example.com')).toBe(false);
  });
});

/* ================= 5. Access token lifetimes ================= */

describe('access tokens: 15 minutes for the team, an hour for the apps', () => {
  const life = (role: string) => {
    const t = jwt.decode(generateAccessToken({ user_id: randomUUID(), phone_number: '+2348030000001', role })) as { iat: number; exp: number };
    return t.exp - t.iat;
  };

  it('admin 900 s; buyer, seller and staff 3600 s', () => {
    expect(life('admin')).toBe(900);
    expect(life('bidder')).toBe(3600);
    expect(life('seller')).toBe(3600);
    expect(life('staff')).toBe(3600);
  });

  it('reads lifetimes like jsonwebtoken does', () => {
    expect(expiryToSeconds('15m')).toBe(900);
    expect(expiryToSeconds('1h')).toBe(3600);
    expect(expiryToSeconds('24h')).toBe(86_400);
    expect(expiryToSeconds('soon')).toBeNull();
    expect(config.jwt.accessExpiry).toBe('1h');
    expect(config.jwt.adminAccessExpiry).toBe('15m');
  });

  it.each([
    ['24h', '7d', '1h', '15m'],
    ['30m', '10m', '30m', '10m'],
    ['', '', '1h', '15m'],
  ])('env %s / %s → app %s, team %s (longer values fall back to the cap, the server still starts)', (app, admin, wantApp, wantAdmin) => {
    const saved = { app: process.env.JWT_ACCESS_EXPIRY, admin: process.env.JWT_ADMIN_ACCESS_EXPIRY };
    process.env.JWT_ACCESS_EXPIRY = app;
    process.env.JWT_ADMIN_ACCESS_EXPIRY = admin;
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const fresh = require('../../config').default;
        expect(fresh.jwt.accessExpiry).toBe(wantApp);
        expect(fresh.jwt.adminAccessExpiry).toBe(wantAdmin);
      });
    } finally {
      process.env.JWT_ACCESS_EXPIRY = saved.app;
      process.env.JWT_ADMIN_ACCESS_EXPIRY = saved.admin;
      if (saved.app === undefined) delete process.env.JWT_ACCESS_EXPIRY;
      if (saved.admin === undefined) delete process.env.JWT_ADMIN_ACCESS_EXPIRY;
    }
  });
});

/* ================= 6. No account enumeration ================= */

describe('resend-otp, register and sign-up never say whether an account exists', () => {
  it('resend-otp: unknown, verified and unverified accounts get the same shape, echoing only what was typed', async () => {
    addUser({ email: 'verified@example.com', phoneNumber: '+2348030000011' });
    addUser({ email: 'pending@example.com', phoneNumber: '+2348030000012', isVerified: false });
    const shape = async (identifier: string) => {
      const r = await resendOTP(identifier);
      expect(r).toEqual({ verification_id: expect.any(String), ...(identifier.includes('@') ? { phone_number: identifier, email: identifier } : { phone_number: identifier }) });
      return Object.keys(r).sort().join(',');
    };
    const shapes = new Set([
      await shape('nobody@example.com'),
      await shape('verified@example.com'),
      await shape('pending@example.com'),
    ]);
    expect(shapes.size).toBe(1);
    // The account's phone number never comes back for an email (it used to).
    const r = await resendOTP('pending@example.com');
    expect(JSON.stringify(r)).not.toContain('+2348030000012');
    // Only the unverified account was sent a code.
    expect(mockSent.filter(m => m.kind === 'code').map(m => m.to)).toEqual(['pending@example.com', 'pending@example.com']);
  });

  it('verify-otp on a stand-in answers like a wrong code: "Invalid OTP code" ×4, then too many', async () => {
    const { verification_id } = await resendOTP('nobody@example.com');
    for (let i = 0; i < 4; i++) expect(await answer(verifyOTP({ verification_id, otp: '123456' }))).toBe('Invalid OTP code');
    expect(await answer(verifyOTP({ verification_id, otp: '123456' }))).toBe('Too many wrong codes. Request a new one.');
  });

  it('register: a taken number or email gets the same answer as a new account, makes nothing, and emails the owner', async () => {
    addUser({ email: 'ada@example.com', phoneNumber: '+2348030000021' });
    const base = { full_name: 'Someone', password: 'Abc12345', accepted_terms: true };
    const taken = await registerUser({ ...base, phone_number: '08030000021', email: 'new@example.com' } as any);
    const takenEmail = await registerUser({ ...base, phone_number: '08030000099', email: 'ADA@example.com' } as any);
    const fresh = await registerUser({ ...base, phone_number: '08030000022', email: 'fresh@example.com' } as any);
    expect(Object.keys(taken)).toEqual(Object.keys(fresh));
    expect(Object.keys(takenEmail)).toEqual(['verification_id']);
    expect(mockDb.user.rows).toHaveLength(2);
    expect(mockSent.filter(m => m.kind === 'account_exists').map(m => m.to)).toEqual(['ada@example.com', 'ada@example.com']);
    expect(mockSent.filter(m => m.kind === 'code').map(m => m.to)).toEqual(['fresh@example.com']);
    expect(await answer(verifyOTP({ verification_id: taken.verification_id, otp: '123456' }))).toBe('Invalid OTP code');
  });

  it('buyer sign-up: a taken email gets the same answer, no code (the inbox is told to log in), and "Send a new code" sends none', async () => {
    addUser({ email: 'ada@example.com' });
    const taken = await startEmailSignup('Ada@Example.com');
    const fresh = await startEmailSignup('new@example.com');
    expect(Object.keys(taken).sort()).toEqual(Object.keys(fresh).sort());
    expect(taken.email).toBe('ada@example.com');
    expect(mockSent.filter(m => m.to === 'ada@example.com').map(m => m.kind)).toEqual(['account_exists']);
    await resendEmailSignup(taken.verification_id);
    expect(mockSent.filter(m => m.to === 'ada@example.com').map(m => m.kind)).toEqual(['account_exists', 'account_exists']);
    for (let i = 0; i < 4; i++) {
      expect(await answer(verifyEmailSignup({ verification_id: taken.verification_id, otp: '123456' }))).toBe(
        "That code isn't right. Check it and try again."
      );
    }
    expect(await answer(verifyEmailSignup({ verification_id: taken.verification_id, otp: '123456' }))).toBe(
      'Too many wrong codes. Request a new one.'
    );
  });

  it('seller sign-up: a buyer or seller email gets the same answer as a new one (it used to say which)', async () => {
    addUser({ email: 'buyer@example.com', role: 'bidder' });
    addUser({ email: 'seller@example.com', role: 'seller' });
    const answers = await Promise.all(
      ['buyer@example.com', 'seller@example.com', 'brand-new@example.com'].map(e => startSellerSignup(e).then(r => Object.keys(r).sort().join(',')))
    );
    expect(new Set(answers).size).toBe(1);
    expect(mockSent.filter(m => m.kind === 'code').map(m => m.to)).toEqual(['brand-new@example.com']);
  });

  it('log in: an unknown email takes a password compare too (same answer as a wrong password)', async () => {
    addUser({ email: 'ada@example.com' });
    expect(await answer(loginUser({ identifier: 'nobody@example.com', password: 'x' } as any))).toBe(
      await answer(loginUser({ identifier: 'ada@example.com', password: 'x' } as any))
    );
  });
});

/* ================= 7. Phone numbers ================= */

describe('phone numbers: Nigerian mobiles, +999 test numbers outside production', () => {
  it('reads Nigerian numbers in every usual form', () => {
    expect(acceptablePhone('0803 123 4567')).toBe('+2348031234567');
    expect(acceptablePhone('+234 803 123 4567')).toBe('+2348031234567');
    expect(acceptablePhone('2348031234567')).toBe('+2348031234567');
    expect(acceptablePhone('8031234567')).toBe('+2348031234567');
    expect(acceptablePhone('09012345678')).toBe('+2349012345678');
  });

  it('refuses other countries, landlines and junk', () => {
    expect(acceptablePhone('+447911123456')).toBeNull();
    expect(acceptablePhone('+12025550123')).toBeNull();
    expect(acceptablePhone('+2341234567')).toBeNull();
    expect(acceptablePhone('012345678')).toBeNull();
    expect(acceptablePhone('')).toBeNull();
  });

  it('+999 test numbers: taken outside production, refused in production, never texted', () => {
    expect(acceptablePhone('+999000000101')).toBe('+999000000101');
    const saved = config.appEnv;
    (config as any).appEnv = 'production';
    try {
      expect(acceptablePhone('+999000000101')).toBeNull();
    } finally {
      (config as any).appEnv = saved;
    }
    expect(mayText('+999000000101')).toBe(false);
    expect(mayText('+447911123456')).toBe(false);
    expect(mayText('+2348031234567')).toBe(true);
  });

  it('register refuses a foreign number before anything is made or sent', async () => {
    const base = { full_name: 'Someone', password: 'Abc12345', accepted_terms: true };
    expect(await answer(registerUser({ ...base, phone_number: '+447911123456' } as any))).toBe(
      'Enter a Nigerian mobile number, like 0803 000 0000.'
    );
    expect(mockDb.user.rows).toHaveLength(0);
    expect(mockSent).toHaveLength(0);
  });

  it('the team invite page takes the same numbers', async () => {
    mockDb.adminInvite = table();
    mockDb.adminInvite.rows.push({
      id: randomUUID(),
      tokenHash: createHash('sha256').update('tok').digest('hex'),
      email: 'new.member@example.com',
      fullName: 'New Member',
      expiresAt: future(60),
      acceptedAt: null,
      revokedAt: null,
      roleId: 'r1',
      role: { id: 'r1', name: 'Support', isSuper: false, permissions: {}, key: 'support', tint: 'blue', description: '' },
    });
    const result = await answer(
      team.acceptInvite('tok', { full_name: 'New Member', phone_number: '+447911123456', password: 'Long-password-12345' }, {}, {} as Request)
    );
    expect(result).toBe('Enter a Nigerian mobile number, like 0803 123 4567.');
  });
});

/* ================= Owner's rule: link Google / Apple while signed in ================= */

describe('linking Google while signed in (Settings › Password & security)', () => {
  beforeEach(() => {
    config.google.clientIds = ['web-client'];
    mockVerifyGoogle.mockResolvedValue({ provider: 'google', providerUserId: 'g-1', email: 'ada@gmail.com', emailVerified: true });
  });

  it('needs "Confirm it\'s you": an old app is told to update; a token links it', async () => {
    const user = addUser();
    expect(await answer(linkSocialAccount(user.id, { provider: 'google', id_token: 'tok' }, { sid: SID }))).toBe(
      'Update the app to change this.'
    );
    const r = await linkSocialAccount(user.id, { provider: 'google', id_token: 'tok' }, await tokenFor(user));
    expect(r.accounts).toEqual([expect.objectContaining({ provider: 'google', email: 'ada@gmail.com' })]);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'social_account_linked', userId: user.id }));
    // Linking the same one again is fine.
    await expect(linkSocialAccount(user.id, { provider: 'google', id_token: 'tok' }, await tokenFor(user))).resolves.toEqual(r);
    expect(await listLinkedAccounts(user.id)).toEqual(r);
  });

  it('a Google account already on another account is refused', async () => {
    const someone = addUser();
    mockDb.socialAccount.rows.push({ id: randomUUID(), userId: someone.id, provider: 'google', providerUserId: 'g-1', email: null });
    const user = addUser();
    expect(await answer(linkSocialAccount(user.id, { provider: 'google', id_token: 'tok' }, await tokenFor(user)))).toBe(
      'That Google account is already linked to another Gadgets Bidding account.'
    );
  });

  it('a second Google account on the same account is refused', async () => {
    const user = addUser();
    mockDb.socialAccount.rows.push({ id: randomUUID(), userId: user.id, provider: 'google', providerUserId: 'g-0', email: null });
    expect(await answer(linkSocialAccount(user.id, { provider: 'google', id_token: 'tok' }, await tokenFor(user)))).toBe(
      'Your account is already linked to a Google account.'
    );
  });
});

/* ================= Owner's rule: admin "Reset 2-step" for sellers ================= */

describe('admin Reset 2-step for a seller', () => {
  const seller = () =>
    addUser({
      role: 'seller',
      email: 'shop@example.com',
      twoFactorEnabled: true,
      twoFactorMethod: 'totp',
      totpSecret: writeTotpStore({ s: generateTotpSecret() }),
      sellerApplication: { ownerName: 'Chidi Okafor', businessName: 'Okafor Phones' },
    });
  const adminReq = (admin: Row, proof: { token?: unknown; sid?: string }, isSuper = true) =>
    ({ user: { user_id: admin.id, sid: proof.sid }, admin: { is_super: isSuper }, body: { reauth_token: proof.token } }) as unknown as Request;

  it('is Super admin only in the route map (a Users "manage" role is refused)', () => {
    const path = `/api/v1/admin/people/sellers/${randomUUID()}/reset-two-step`;
    expect(areasForRequest('POST', path)).toBeNull();
    const usersManager = { role_id: 'r', is_super: false, permissions: { users: 'manage' } as any, two_factor: true };
    expect(checkAdminRequest(usersManager, { method: 'POST', originalUrl: path })).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(checkAdminRequest({ ...usersManager, is_super: true }, { method: 'POST', originalUrl: path })).toBeNull();
  });

  it('a non-Super admin is refused by the service too; without "Confirm it\'s you" the page is told to reload', async () => {
    const admin = addUser({ role: 'admin' });
    const s = seller();
    expect(await answer(resetSellerTwoStep(adminReq(admin, { sid: SID }, false), s.id))).toBe('Only a Super admin can do this.');
    expect(await answer(resetSellerTwoStep(adminReq(admin, { sid: SID }), s.id))).toBe('Reload the page to change this.');
    expect(s.twoFactorEnabled).toBe(true);
  });

  it('turns 2-step off, signs every session out, pauses payouts 72 h, emails the seller and audits it', async () => {
    const admin = addUser({ role: 'admin' });
    const s = seller();
    const sellerSessions = sessions(s);
    mockDb.twoFactorBackupCode.rows.push({ id: randomUUID(), userId: s.id, codeHash: 'x', usedAt: null });
    const r = await resetSellerTwoStep(adminReq(admin, await tokenFor(admin)), s.id);

    expect(s).toMatchObject({ twoFactorEnabled: false, twoFactorMethod: null, totpSecret: null });
    expect(mockDb.twoFactorBackupCode.rows.filter((c: Row) => c.userId === s.id && !c.usedAt)).toHaveLength(0);
    expect([sellerSessions.current(), ...sellerSessions.others()].every((t: Row) => t.isRevoked)).toBe(true);
    const hours = (s.payoutsPausedUntil.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71.9);
    expect(hours).toBeLessThanOrEqual(72);
    expect(r).toMatchObject({ two_step_enabled: false, signed_out: 3 });
    expect(mockSent).toContainEqual(expect.objectContaining({ to: 'shop@example.com', kind: 'two_step_reset' }));
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'seller_two_step_reset', resourceId: s.id, changes: expect.objectContaining({ method: 'totp' }) })
    );
  });

  it('keeps a longer pause already in place (a payout account change)', async () => {
    const admin = addUser({ role: 'admin' });
    const later = new Date(Date.now() + 6 * 24 * 3_600_000);
    const s = seller();
    s.payoutsPausedUntil = later;
    await resetSellerTwoStep(adminReq(admin, await tokenFor(admin)), s.id);
    expect(s.payoutsPausedUntil).toEqual(later);
  });

  it('refuses when 2-step is already off', async () => {
    const admin = addUser({ role: 'admin' });
    const s = seller();
    s.twoFactorEnabled = false;
    expect(await answer(resetSellerTwoStep(adminReq(admin, await tokenFor(admin)), s.id))).toBe(
      'Okafor Phones doesn’t have 2-step sign-in on.'
    );
  });
});

/* ================= Owner's rule: payout account needs "Confirm it's you" ================= */

describe('saving the payout account needs "Confirm it\'s you" (password + 2-step code)', () => {
  const approvedSeller = (over: Row = {}) =>
    addUser({
      role: 'seller',
      businessName: 'Okafor Phones Ltd',
      sellerKybStatus: 'approved',
      twoFactorEnabled: true,
      twoFactorMethod: 'email',
      payoutBankCode: null,
      payoutAccountNumber: null,
      payoutAccountName: null,
      sellerApplication: { status: 'approved', businessName: 'Okafor Phones Ltd' },
      ...over,
    });

  beforeEach(() => {
    mockListBanks.mockResolvedValue([{ id: 1, name: 'Test Bank', code: '058' }]);
    mockResolve.mockResolvedValue({ account_name: 'OKAFOR PHONES LIMITED' });
  });

  it('an old app (password, no token) is told to update the app; nothing is checked with the bank', async () => {
    const s = approvedSeller();
    const attempt = setPayoutAccount(s.id, { bankCode: '058', accountNumber: '0123456789', reauth: { sid: SID } });
    await expect(attempt).rejects.toMatchObject({ message: 'Update the app to change this.', status: 400, code: 'REAUTH_REQUIRED' });
    expect(mockResolve).not.toHaveBeenCalled();
    expect(s.payoutAccountNumber).toBeNull();
  });

  it('a token from another session is refused', async () => {
    const s = approvedSeller();
    const proof = await tokenFor(s, '33333333-2222-4333-8444-555555555555');
    await expect(setPayoutAccount(s.id, { bankCode: '058', accountNumber: '0123456789', reauth: { token: proof.token, sid: SID } })).rejects.toMatchObject({
      code: 'REAUTH_EXPIRED',
    });
  });

  it('with the password and the emailed 2-step code: saved', async () => {
    const s = approvedSeller();
    const proof = await tokenFor(s);
    expect(mockSent.some(m => m.to === s.email && m.code)).toBe(true); // the 2-step code was asked for
    const saved = await setPayoutAccount(s.id, { bankCode: '058', accountNumber: '0123456789', reauth: proof });
    expect(saved).toMatchObject({ account_number_last4: '6789', account_name: 'OKAFOR PHONES LIMITED' });
  });
});
