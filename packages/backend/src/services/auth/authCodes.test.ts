/**
 * ROADMAP #21: every typed 6-digit code (and authenticator / backup code) gets 5 guesses. The guess is
 * counted on its user_verifications row before the compare; the 5th wrong one kills the code, so a
 * right 6th guess is refused. Sending a new code (or signing in again) starts a fresh count.
 *
 * ROADMAP #22: changing the email or phone, 2-step (on/off, method, backup codes, a member's reset) and
 * deleting the account need a "Confirm it's you" token: the password, plus the 2-step code when it's
 * on. Google/Apple accounts may use an emailed code instead of the password. Old apps (no token) are
 * refused with "Update the app…".
 *
 * In-memory database (the attempt-counting UPDATE is simulated row by row); the real statement is
 * proven against Postgres with parallel guesses in scripts/code-attempts-e2e.ts. Nothing is sent: the
 * email/SMS senders are mocked and record the codes.
 */
import { randomUUID } from 'crypto';

type Row = Record<string, any>;

const mockSent: Array<{ to: string; code: string; via: 'email' | 'sms' }> = [];
let mockDb: any;

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_target, key) => mockDb?.[key] }),
}));
jest.mock('../notification/email.service', () => ({
  sendOTPEmail: async (to: string, code: string) => {
    mockSent.push({ to, code, via: 'email' });
    return true;
  },
  sendPasswordResetEmail: async (to: string, code: string) => {
    mockSent.push({ to, code, via: 'email' });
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
    mockSent.push({ to, code, via: 'sms' });
    return true;
  },
}));
jest.mock('../notification/notification.service', () => ({ createNotification: async () => undefined }));
jest.mock('../audit/audit.service', () => ({
  recordAuditEvent: async () => undefined,
  recordAuditEventSafe: jest.fn(),
}));
jest.mock('../../utils/password', () => ({
  hashPassword: async (pw: string) => `hash:${pw}`,
  comparePassword: async (pw: string, hash: string) => hash === `hash:${pw}`,
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import type { Request, Response } from 'express';
import {
  completeTwoFactorLogin,
  deleteAccount,
  loginUser,
  resendEmailSignup,
  resendPasswordReset,
  setTwoFactor,
  startEmailSignup,
  startPasswordReset,
  verifyEmailSignup,
  verifyOTP,
  verifyPasswordReset,
} from './auth.service';
import { confirmTwoFactorSetup, getTwoFactorStatus, newBackupCodes, startTwoFactorSetup } from './twoFactor.service';
import { confirmItsYou, reauthOptions } from './reauth.service';
import { makeBackupCodes } from './backupCodes';
import { currentStep, totpCode, writeTotpStore, generateTotpSecret } from './totp';
import { MAX_CODE_ATTEMPTS } from './codeAttempts';
import { finishContactChange, resendContactCode, startContactChange } from '../buyer/contact.service';
import * as team from '../admin/team.service';
import * as authController from '../../api/controllers/auth.controller';
import { recordAuditEventSafe } from '../audit/audit.service';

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
      return false;
    }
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
  const find = (args: Row = {}) => rows.find(r => matches(r, args.where));
  const create = (data: Row) => {
    const row = { id: randomUUID(), createdAt: new Date(), ...defaults(), ...data };
    rows.push(row);
    return row;
  };
  return {
    rows,
    findFirst: jest.fn(async (args: Row = {}) => (find(args) ? view(find(args)!, args) : null)),
    findUnique: jest.fn(async (args: Row = {}) => (find(args) ? view(find(args)!, args) : null)),
    findMany: jest.fn(async (args: Row = {}) => rows.filter(r => matches(r, args.where)).map(r => view(r, args))),
    count: jest.fn(async (args: Row = {}) => rows.filter(r => matches(r, args.where)).length),
    create: jest.fn(async (args: Row) => view(create(args.data), args)),
    createMany: jest.fn(async (args: Row) => ({ count: (args.data as Row[]).map(create).length })),
    update: jest.fn(async (args: Row) => {
      const row = find(args);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      apply(row, args.data);
      return view(row, args);
    }),
    updateMany: jest.fn(async (args: Row) => {
      const list = rows.filter(r => matches(r, args.where));
      list.forEach(r => apply(r, args.data));
      return { count: list.length };
    }),
    upsert: jest.fn(async (args: Row) => {
      const row = find(args);
      if (row) apply(row, args.update);
      return row ?? create(args.create);
    }),
    deleteMany: jest.fn(async (args: Row = {}) => {
      const gone = rows.filter(r => matches(r, args.where));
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

/** Models a test doesn't look at: empty reads, no-op writes. */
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
    // Per-account limits (accountLimits.ts): INSERT … ON CONFLICT DO UPDATE … WHERE hits < max RETURNING.
    // Values in order: key, window, window, max, lock, lock, max.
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
    // The attempt counter: UPDATE … SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2 RETURNING …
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
const OTHER_SID = '99999999-2222-4333-8444-555555555555';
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
    createdAt: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
    ...over,
  };
  mockDb.user.rows.push(row);
  return row;
};

const totpUser = (over: Row = {}) => {
  const secret = generateTotpSecret();
  const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret: writeTotpStore({ s: secret }), ...over });
  return { user, secret };
};

/** The newest code sent to this address. */
const lastCode = (to: string) => [...mockSent].reverse().find(m => m.to === to)?.code ?? '';
/** A code that isn't this one. */
const notThe = (code: string) => (code === '000000' ? '111111' : '000000');
/** Codes that the authenticator won't accept right now (outside the ±1 step window). */
const wrongTotp = (secret: string) => {
  const live = new Set([-1, 0, 1].map(d => totpCode(secret, currentStep() + d)));
  return Array.from({ length: 20 }, (_, i) => String(100000 + i * 37_123).slice(0, 6)).filter(c => !live.has(c));
};
const attemptsOn = (id: string) => mockDb.userVerification.rows.find((r: Row) => r.id === id)?.attempts;

const rejectsWith = async (p: Promise<unknown>, message: string | RegExp) => {
  await expect(p).rejects.toThrow(message);
};

const TOO_MANY = 'Too many wrong codes. Request a new one.';
const TOO_MANY_SIGN_IN = 'Too many wrong codes. Sign in again.';

/** A "Confirm it's you" token for a user with 2-step off (or a full one through every step). */
const tokenFor = async (user: Row, sid = SID, code?: () => string) => {
  let r: any = await confirmItsYou(user.id, sid, { password: PASSWORD });
  while (r.code_required) r = await confirmItsYou(user.id, sid, { reauth_id: r.reauth_id, code: code!() });
  return { token: r.reauth_token as string, sid };
};

beforeEach(() => {
  mockDb = makeDb();
  mockSent.length = 0;
});

/* ================= #21 ================= */

describe('every code gets 5 guesses (ROADMAP #21)', () => {
  describe('phone sign-up code (POST /auth/verify-otp)', () => {
    const seed = () => {
      const user = addUser({ isVerified: false });
      const v = mockDb.userVerification.rows;
      const row = { id: randomUUID(), userId: user.id, verificationType: 'phone', verificationCode: '482913', target: null, isVerified: false, attempts: 0, expiresAt: future() };
      v.push(row);
      return row;
    };

    it('4 wrong then right: signed in', async () => {
      const row = seed();
      for (let i = 0; i < 4; i++) await rejectsWith(verifyOTP({ verification_id: row.id, otp: '000000' }), 'Invalid OTP code');
      const tokens = await verifyOTP({ verification_id: row.id, otp: '482913' });
      expect(tokens.access_token).toBeTruthy();
    });

    it('5 wrong then right: refused, the code is dead', async () => {
      const row = seed();
      for (let i = 0; i < 4; i++) await rejectsWith(verifyOTP({ verification_id: row.id, otp: '000000' }), 'Invalid OTP code');
      await rejectsWith(verifyOTP({ verification_id: row.id, otp: '000000' }), TOO_MANY);
      await rejectsWith(verifyOTP({ verification_id: row.id, otp: '482913' }), TOO_MANY);
      expect(attemptsOn(row.id)).toBe(MAX_CODE_ATTEMPTS);
      expect(mockDb.refreshToken.rows).toHaveLength(0);
    });
  });

  describe('email sign-up code (buyer, seller and store staff: POST …/verify)', () => {
    it('4 wrong then right: confirmed', async () => {
      const { verification_id } = await startEmailSignup('new@example.com');
      const code = lastCode('new@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(verifyEmailSignup({ verification_id, otp: notThe(code) }), "That code isn't right");
      await expect(verifyEmailSignup({ verification_id, otp: code })).resolves.toEqual({ verification_id, email: 'new@example.com' });
    });

    it('5 wrong then right: refused; "Send a new code" gives 5 fresh guesses', async () => {
      const { verification_id } = await startEmailSignup('new@example.com');
      const code = lastCode('new@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(verifyEmailSignup({ verification_id, otp: notThe(code) }), "That code isn't right");
      await rejectsWith(verifyEmailSignup({ verification_id, otp: notThe(code) }), TOO_MANY);
      await rejectsWith(verifyEmailSignup({ verification_id, otp: code }), TOO_MANY);

      await resendEmailSignup(verification_id);
      const fresh = lastCode('new@example.com');
      expect(attemptsOn(verification_id)).toBe(0);
      await expect(verifyEmailSignup({ verification_id, otp: fresh })).resolves.toMatchObject({ verification_id });
    });
  });

  describe('password reset code', () => {
    it('4 wrong then right: confirmed; 5 wrong then right: refused', async () => {
      addUser({ email: 'ada@example.com' });
      const first = await startPasswordReset('ada@example.com');
      const code = lastCode('ada@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(verifyPasswordReset({ verification_id: first.verification_id, otp: notThe(code) }), "isn't right");
      await expect(verifyPasswordReset({ verification_id: first.verification_id, otp: code })).resolves.toEqual({ verification_id: first.verification_id });

      const second = await startPasswordReset('ada@example.com');
      const code2 = lastCode('ada@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(verifyPasswordReset({ verification_id: second.verification_id, otp: notThe(code2) }), "isn't right");
      await rejectsWith(verifyPasswordReset({ verification_id: second.verification_id, otp: notThe(code2) }), TOO_MANY);
      await rejectsWith(verifyPasswordReset({ verification_id: second.verification_id, otp: code2 }), TOO_MANY);
    });

    it('an unknown email answers exactly like a real one (wrong, too many, resend), and nothing is sent', async () => {
      addUser({ email: 'ada@example.com' });
      const real = await startPasswordReset('ada@example.com');
      const unknown = await startPasswordReset('nobody@example.com');
      const answers = async (id: string) => {
        const out: string[] = [];
        for (let i = 0; i < 6; i++) {
          out.push(await verifyPasswordReset({ verification_id: id, otp: '000000' }).then(() => 'ok', (e: Error) => e.message));
        }
        out.push(JSON.stringify(Object.keys(await resendPasswordReset(id)).sort()));
        out.push(await verifyPasswordReset({ verification_id: id, otp: '000000' }).then(() => 'ok', (e: Error) => e.message));
        return out;
      };
      // '000000' is never a real code here (generateOTP makes 100000–999998).
      expect(await answers(unknown.verification_id)).toEqual(await answers(real.verification_id));
      expect(mockSent.some(m => m.to === 'nobody@example.com')).toBe(false);
    });

    it('ten guesses at once: five are counted, the code is dead', async () => {
      addUser({ email: 'ada@example.com' });
      const { verification_id } = await startPasswordReset('ada@example.com');
      const code = lastCode('ada@example.com');
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => verifyPasswordReset({ verification_id, otp: notThe(code) }))
      );
      expect(results.every(r => r.status === 'rejected')).toBe(true);
      expect(attemptsOn(verification_id)).toBe(MAX_CODE_ATTEMPTS);
      await rejectsWith(verifyPasswordReset({ verification_id, otp: code }), TOO_MANY);
    });
  });

  describe('2-step sign-in challenge (POST /auth/login/2fa)', () => {
    const signIn = async (user: Row) => {
      const r: any = await loginUser({ identifier: user.email, password: PASSWORD } as any);
      expect(r.two_factor_required).toBe(true);
      return r.verification_id as string;
    };

    it.each([
      ['emailed', { twoFactorEnabled: true, twoFactorMethod: 'email' }],
      ['texted', { twoFactorEnabled: true, twoFactorMethod: 'sms', twoFactorPhone: '+2348030000009' }],
    ])('%s code: 4 wrong then right signs in; 5 wrong then right is refused (sign in again)', async (_label, over) => {
      const user = addUser(over);
      const to = (over as Row).twoFactorPhone ?? user.email;

      const id = await signIn(user);
      for (let i = 0; i < 4; i++) {
        await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: notThe(lastCode(to)) }), "didn't match");
      }
      await expect(completeTwoFactorLogin({ verification_id: id, otp: lastCode(to) })).resolves.toHaveProperty('access_token');

      const id2 = await signIn(user);
      for (let i = 0; i < 4; i++) {
        await rejectsWith(completeTwoFactorLogin({ verification_id: id2, otp: notThe(lastCode(to)) }), "didn't match");
      }
      await rejectsWith(completeTwoFactorLogin({ verification_id: id2, otp: notThe(lastCode(to)) }), TOO_MANY_SIGN_IN);
      await rejectsWith(completeTwoFactorLogin({ verification_id: id2, otp: lastCode(to) }), TOO_MANY_SIGN_IN);
    });

    it('authenticator app: 5 wrong kill the challenge (not the secret); signing in again works', async () => {
      const { user, secret } = totpUser();
      const savedSecret = user.totpSecret;
      const wrong = wrongTotp(secret);

      const id = await signIn(user);
      for (let i = 0; i < 4; i++) await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: wrong[i] }), "didn't match");
      await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: wrong[4] }), TOO_MANY_SIGN_IN);
      await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: totpCode(secret) }), TOO_MANY_SIGN_IN);
      expect(user.totpSecret).toBe(savedSecret);

      const again = await signIn(user);
      for (let i = 0; i < 4; i++) await rejectsWith(completeTwoFactorLogin({ verification_id: again, otp: wrong[i] }), "didn't match");
      await expect(completeTwoFactorLogin({ verification_id: again, otp: totpCode(secret) })).resolves.toHaveProperty('access_token');
    });

    it('backup codes count on the same challenge: 5 wrong and a real one is refused (and stays unused)', async () => {
      const { user } = totpUser({ role: 'admin' });
      const [real] = await makeBackupCodes(user.id);
      const id = await signIn(user);
      for (let i = 0; i < 4; i++) {
        await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: `zzzz-zzzz-z${i + 2}` }), "backup code didn't work");
      }
      await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: 'zzzz-zzzz-zz' }), TOO_MANY_SIGN_IN);
      await rejectsWith(completeTwoFactorLogin({ verification_id: id, otp: real }), TOO_MANY_SIGN_IN);
      expect(mockDb.twoFactorBackupCode.rows.every((c: Row) => c.usedAt === null)).toBe(true);
    });
  });

  describe('2-step set-up confirm (POST /auth/2fa/confirm)', () => {
    it('texted code: 5 wrong then right refused; a new code works', async () => {
      const user = addUser({ role: 'seller', sellerApplication: { businessPhone: '08030000077' } });
      const proof = await tokenFor(user);
      const { verification_id } = (await startTwoFactorSetup(user.id, 'sms', proof)) as any;
      const code = lastCode('+2348030000077');
      for (let i = 0; i < 4; i++) {
        await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'sms', code: notThe(code), verification_id }), "didn't match");
      }
      await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'sms', code: notThe(code), verification_id }), TOO_MANY);
      await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'sms', code, verification_id }), TOO_MANY);
      expect(user.twoFactorEnabled).toBe(false);

      const again = (await startTwoFactorSetup(user.id, 'sms', proof)) as any;
      await expect(
        confirmTwoFactorSetup(user.id, { method: 'sms', code: lastCode('+2348030000077'), verification_id: again.verification_id })
      ).resolves.toMatchObject({ two_factor_enabled: true, two_factor_method: 'sms' });
    });

    it('authenticator app: 5 wrong then right refused (start again); 4 wrong then right turns it on', async () => {
      const user = addUser({ role: 'admin' });
      const proof = await tokenFor(user);
      const first = (await startTwoFactorSetup(user.id, 'totp', proof)) as any;
      const wrong = wrongTotp(first.secret);
      for (let i = 0; i < 4; i++) await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'totp', code: wrong[i] }), "didn't match");
      await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'totp', code: wrong[4] }), 'Too many wrong codes. Start again.');
      await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'totp', code: totpCode(first.secret) }), 'Too many wrong codes. Start again.');
      expect(user.twoFactorEnabled).toBe(false);

      const second = (await startTwoFactorSetup(user.id, 'totp', proof)) as any;
      const wrong2 = wrongTotp(second.secret);
      for (let i = 0; i < 4; i++) await rejectsWith(confirmTwoFactorSetup(user.id, { method: 'totp', code: wrong2[i] }), "didn't match");
      const on = await confirmTwoFactorSetup(user.id, { method: 'totp', code: totpCode(second.secret), backup_codes: true });
      expect(on).toMatchObject({ two_factor_enabled: true, two_factor_method: 'totp' });
      // The first backup codes come with the confirm (the app's code can't be used twice to make them).
      expect(on.backup_codes).toHaveLength(8);
    });
  });

  describe('email / phone change code (POST /me/contact/verify)', () => {
    it('5 wrong then right refused; "Send a new code" gives 5 fresh guesses; 4 wrong then right saves it', async () => {
      const user = addUser();
      const proof = await tokenFor(user);
      const { verification_id } = await startContactChange(user.id, 'email', 'next@example.com', proof);
      const code = lastCode('next@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(finishContactChange(user.id, verification_id, notThe(code)), "isn't right");
      await rejectsWith(finishContactChange(user.id, verification_id, notThe(code)), TOO_MANY);
      await rejectsWith(finishContactChange(user.id, verification_id, code), TOO_MANY);
      expect(user.email).not.toBe('next@example.com');

      await resendContactCode(user.id, verification_id);
      const fresh = lastCode('next@example.com');
      for (let i = 0; i < 4; i++) await rejectsWith(finishContactChange(user.id, verification_id, notThe(fresh)), "isn't right");
      await finishContactChange(user.id, verification_id, fresh);
      expect(user.email).toBe('next@example.com');
    });
  });

  describe('"Confirm it\'s you" code (POST /auth/reauth)', () => {
    it('5 wrong then right refused; starting again sends a code with fresh guesses', async () => {
      const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
      const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
      expect(r).toMatchObject({ code_required: true, method: 'email' });
      const code = lastCode(user.email);
      for (let i = 0; i < 4; i++) await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: notThe(code) }), "didn't match");
      await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: notThe(code) }), TOO_MANY);
      await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code }), TOO_MANY);

      const again: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
      await expect(confirmItsYou(user.id, SID, { reauth_id: again.reauth_id, code: lastCode(user.email) })).resolves.toHaveProperty(
        'reauth_token'
      );
    });
  });
});

/* ================= #22 ================= */

type Endpoint = {
  name: string;
  /** Account state the change starts from. */
  seed: () => Row;
  run: (user: Row, proof: { token?: unknown; sid?: string }) => Promise<unknown>;
  /** What an old app (no token) is told. */
  old: string;
  /** The change happened. */
  changed: (user: Row) => boolean;
};

const adminReq = (user: Row, proof: { token?: unknown; sid?: string }) =>
  ({ user: { user_id: user.id, sid: proof.sid }, admin: { is_super: true }, body: { reauth_token: proof.token } }) as unknown as Request;

const memberToReset = () =>
  addUser({ role: 'admin', email: 'member@example.com', twoFactorEnabled: true, twoFactorMethod: 'totp', adminRole: null, invitedBy: null, lastActiveAt: null });

const ENDPOINTS: Endpoint[] = [
  {
    name: 'turn 2-step off (PUT /auth/2fa)',
    seed: () => addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => setTwoFactor(u.id, false, p),
    old: 'Update the app to change this.',
    changed: u => u.twoFactorEnabled === false,
  },
  {
    name: 'change 2-step method: start an authenticator set-up (POST /auth/2fa/setup)',
    seed: () => addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => startTwoFactorSetup(u.id, 'totp', p),
    old: 'Update the app to change this.',
    changed: u => !!u.totpSecret,
  },
  {
    name: 'change 2-step method: text a set-up code (POST /auth/2fa/setup)',
    seed: () => addUser({ role: 'seller', twoFactorEnabled: true, twoFactorMethod: 'email', sellerApplication: { businessPhone: '08030000055' } }),
    run: (u, p) => startTwoFactorSetup(u.id, 'sms', p),
    old: 'Update the app to change this.',
    changed: () => mockSent.some(m => m.via === 'sms'),
  },
  {
    name: 'change email (POST /me/contact/start)',
    seed: () => addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => startContactChange(u.id, 'email', 'next@example.com', p),
    old: 'Update the app to change this.',
    changed: () => mockSent.some(m => m.to === 'next@example.com'),
  },
  {
    name: 'change phone (POST /me/contact/start)',
    seed: () => addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => startContactChange(u.id, 'phone', '0803 123 4567', p),
    old: 'Update the app to change this.',
    changed: () => mockSent.some(m => m.to === '+2348031234567'),
  },
  {
    name: 'delete the account (DELETE /me/account)',
    seed: () => addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => deleteAccount(u.id, p),
    old: 'Update the app to delete your account.',
    changed: u => !!u.deletedAt,
  },
  {
    name: 'new backup codes (POST /admin/me/backup-codes)',
    seed: () => addUser({ role: 'admin', twoFactorEnabled: true, twoFactorMethod: 'email' }),
    run: (u, p) => team.newBackupCodes(adminReq(u, p)),
    old: 'Reload the page to change this.',
    changed: () => mockDb.twoFactorBackupCode.rows.length === 8,
  },
  {
    name: "reset a member's 2-step (POST /admin/team/:id/reset-two-step)",
    seed: () => {
      const actor = addUser({ role: 'admin', twoFactorEnabled: true, twoFactorMethod: 'email' });
      actor.target = memberToReset();
      return actor;
    },
    run: (u, p) => team.resetTwoStep(adminReq(u, p), u.target.id),
    old: 'Reload the page to change this.',
    changed: u => u.target.twoFactorEnabled === false,
  },
];

describe('"Confirm it\'s you" before sensitive changes (ROADMAP #22)', () => {
  describe.each(ENDPOINTS)('$name', ({ seed, run, old, changed }) => {
    it('refuses an old app (no token)', async () => {
      const user = seed();
      await rejectsWith(run(user, { token: undefined, sid: SID }), old);
      expect(changed(user)).toBe(false);
    });

    it('refuses a wrong password: no token is made', async () => {
      const user = seed();
      await rejectsWith(confirmItsYou(user.id, SID, { password: 'wrong-password' }), 'That password didn’t match');
      expect(mockDb.userVerification.rows.some((r: Row) => r.isVerified)).toBe(false);
      expect(changed(user)).toBe(false);
    });

    it('refuses the password alone while 2-step is on (the code is due, no token yet)', async () => {
      const user = seed();
      const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
      expect(r).toMatchObject({ code_required: true, method: 'email' });
      expect(r.reauth_token).toBeUndefined();
      // The check's id isn't a token until the code is in.
      await rejectsWith(run(user, { token: r.reauth_id, sid: SID }), 'Confirm it’s you again.');
      expect(changed(user)).toBe(false);
    });

    it('accepts the password and the 2-step code', async () => {
      const user = seed();
      const proof = await tokenFor(user, SID, () => lastCode(user.email));
      await run(user, proof);
      expect(changed(user)).toBe(true);
    });

    it('refuses a token from another signed-in session, or an expired one', async () => {
      const user = seed();
      const proof = await tokenFor(user, SID, () => lastCode(user.email));
      await rejectsWith(run(user, { ...proof, sid: OTHER_SID }), 'Confirm it’s you again.');
      mockDb.userVerification.rows.find((r: Row) => r.id === proof.token)!.expiresAt = new Date(Date.now() - 1000);
      await rejectsWith(run(user, proof), 'Confirm it’s you again.');
      expect(changed(user)).toBe(false);
    });
  });

  it('2-step off: the password alone confirms (turn 2-step on, delete the account)', async () => {
    const user = addUser();
    const proof = await tokenFor(user);
    await expect(setTwoFactor(user.id, true, proof)).resolves.toMatchObject({ two_factor_enabled: true });
    const other = addUser();
    await deleteAccount(other.id, await tokenFor(other));
    expect(other.deletedAt).toBeTruthy();
  });

  it('authenticator 2-step: the app code (or a backup code) confirms; a used app code is refused', async () => {
    const { user, secret } = totpUser({ role: 'admin' });
    const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    expect(r).toMatchObject({ code_required: true, method: 'totp' });
    const ok: any = await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: totpCode(secret) });
    expect(ok.reauth_token).toBeTruthy();

    const again: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: again.reauth_id, code: totpCode(secret) }), 'just used');
    const [backup] = await makeBackupCodes(user.id);
    await expect(confirmItsYou(user.id, SID, { reauth_id: again.reauth_id, code: backup })).resolves.toHaveProperty('reauth_token');
  });

  it('moving from the authenticator app to emailed codes removes the old backup codes', async () => {
    const { user, secret } = totpUser();
    await makeBackupCodes(user.id);
    const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    const ok: any = await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: totpCode(secret) });
    await expect(setTwoFactor(user.id, true, { token: ok.reauth_token, sid: SID })).resolves.toMatchObject({
      two_factor_enabled: true,
      two_factor_method: 'email',
    });
    expect(mockDb.twoFactorBackupCode.rows.filter((c: Row) => c.userId === user.id)).toHaveLength(0);
  });

  it('someone else\'s token is refused', async () => {
    const a = addUser();
    const b = addUser();
    const proof = await tokenFor(a);
    await rejectsWith(deleteAccount(b.id, proof), 'Confirm it’s you again.');
    expect(b.deletedAt).toBeNull();
  });

  describe('accounts made with Google or Apple (no password they know)', () => {
    const socialUser = (over: Row = {}) => {
      const user = addUser({ passwordHash: 'hash:random-unknown', ...over });
      mockDb.socialAccount.rows.push({ id: randomUUID(), userId: user.id, provider: 'google', providerUserId: 'g-1' });
      return user;
    };

    it('may confirm with a code emailed to the account instead of the password', async () => {
      const user = socialUser();
      await expect(reauthOptions(user.id)).resolves.toMatchObject({ email_code: true, two_factor_method: null });
      const r: any = await confirmItsYou(user.id, SID, { email_code: true });
      expect(r).toMatchObject({ code_required: true, method: 'email' });
      const ok: any = await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: lastCode(user.email) });
      await deleteAccount(user.id, { token: ok.reauth_token, sid: SID });
      expect(user.deletedAt).toBeTruthy();
    });

    it('with 2-step by app on: the emailed code, then the app code', async () => {
      const secret = generateTotpSecret();
      const user = socialUser({ twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret: writeTotpStore({ s: secret }) });
      const first: any = await confirmItsYou(user.id, SID, { email_code: true });
      expect(first.method).toBe('email');
      // A backup code can't stand in for the emailed code (that one stands in for the password).
      const [backup] = await makeBackupCodes(user.id);
      await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: first.reauth_id, code: backup }), "didn't match");
      const second: any = await confirmItsYou(user.id, SID, { reauth_id: first.reauth_id, code: lastCode(user.email) });
      expect(second).toMatchObject({ code_required: true, method: 'totp' });
      const ok: any = await confirmItsYou(user.id, SID, { reauth_id: second.reauth_id, code: totpCode(secret) });
      expect(ok.reauth_token).toBeTruthy();
    });

    it('the emailed code still has the 5-guess limit', async () => {
      const user = socialUser();
      const r: any = await confirmItsYou(user.id, SID, { email_code: true });
      const code = lastCode(user.email);
      for (let i = 0; i < 4; i++) await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: notThe(code) }), "didn't match");
      await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: notThe(code) }), TOO_MANY);
      await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code }), TOO_MANY);
    });

    it('a password-only account must use its password', async () => {
      const user = addUser();
      await expect(reauthOptions(user.id)).resolves.toMatchObject({ email_code: false });
      await rejectsWith(confirmItsYou(user.id, SID, { email_code: true }), 'Enter your password');
      expect(mockSent).toHaveLength(0);
    });
  });

  it('over HTTP: an old app turning 2-step off with its password gets 400 "Update the app to change this."', async () => {
    const user = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    const res = { statusCode: 0, body: null as any, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    await authController.setTwoFactor(
      { user: { user_id: user.id, sid: SID }, body: { enabled: false, password: PASSWORD } } as unknown as Request,
      res as unknown as Response
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, error: 'Update the app to change this.' });
    expect(user.twoFactorEnabled).toBe(true);
  });
});

/* ================= New backup codes outside the admin dashboard ================= */

describe('new backup codes for an app user (POST /auth/2fa/backup-codes)', () => {
  /** An approved seller with 2-step by authenticator app on and their first 8 codes. */
  const seller = async () => {
    const { user, secret } = totpUser({ role: 'seller' });
    const first = await makeBackupCodes(user.id);
    return { user, secret, first };
  };
  const unused = (userId: string) => mockDb.twoFactorBackupCode.rows.filter((c: Row) => c.userId === userId && !c.usedAt);
  const fakeRes = () => ({
    statusCode: 0,
    body: null as any,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
  });

  it('password + app code → 8 new codes; the old ones stop working, the new ones confirm', async () => {
    const { user, secret, first } = await seller();
    const proof = await tokenFor(user, SID, () => totpCode(secret));
    const { codes } = await newBackupCodes(user.id, proof);
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    codes.forEach(c => expect(c).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{2}$/));
    expect(unused(user.id)).toHaveLength(8);
    // Nothing kept in plain text.
    expect(mockDb.twoFactorBackupCode.rows.some((c: Row) => codes.includes(c.codeHash))).toBe(false);

    const again: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    await rejectsWith(confirmItsYou(user.id, SID, { reauth_id: again.reauth_id, code: first[0] }), "That backup code didn't work");
    await expect(confirmItsYou(user.id, SID, { reauth_id: again.reauth_id, code: codes[0] })).resolves.toHaveProperty('reauth_token');
    expect(unused(user.id)).toHaveLength(7);
  });

  it('a lost phone: confirming with a backup code is enough to make a new set', async () => {
    const { user, first } = await seller();
    const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    const ok: any = await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: first[3].toUpperCase().replace(/-/g, ' ') });
    await expect(newBackupCodes(user.id, { token: ok.reauth_token, sid: SID })).resolves.toMatchObject({ codes: expect.any(Array) });
    expect(unused(user.id)).toHaveLength(8);
  });

  it('refuses an old app (no token) and the password alone; the old codes still work', async () => {
    const { user, first } = await seller();
    await rejectsWith(newBackupCodes(user.id, { token: undefined, sid: SID }), 'Update the app to change this.');
    const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    expect(r).toMatchObject({ code_required: true, method: 'totp' });
    await rejectsWith(newBackupCodes(user.id, { token: r.reauth_id, sid: SID }), 'Confirm it’s you again.');
    expect(unused(user.id)).toHaveLength(8);
    const ok: any = await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: first[0] });
    expect(ok.reauth_token).toBeTruthy();
  });

  it('refuses a token from another session, an expired one, or someone else\'s', async () => {
    const { user, secret } = await seller();
    const proof = await tokenFor(user, SID, () => totpCode(secret));
    await rejectsWith(newBackupCodes(user.id, { ...proof, sid: OTHER_SID }), 'Confirm it’s you again.');
    const { user: other } = await seller();
    await rejectsWith(newBackupCodes(other.id, proof), 'Confirm it’s you again.');
    mockDb.userVerification.rows.find((r: Row) => r.id === proof.token)!.expiresAt = new Date(Date.now() - 1000);
    await rejectsWith(newBackupCodes(user.id, proof), 'Confirm it’s you again.');
  });

  it.each([
    ['2-step off', { twoFactorEnabled: false, twoFactorMethod: null }],
    ['emailed codes', { twoFactorEnabled: true, twoFactorMethod: 'email' }],
    ['texted codes', { twoFactorEnabled: true, twoFactorMethod: 'sms', twoFactorPhone: '+2348030000055' }],
  ])('%s: refused before anything is checked, no codes made', async (_name, over) => {
    const user = addUser({ role: 'seller', ...over });
    await rejectsWith(newBackupCodes(user.id, { token: randomUUID(), sid: SID }), 'Backup codes come with 2-step sign-in by authenticator app');
    expect(mockDb.twoFactorBackupCode.rows).toHaveLength(0);
  });

  it('GET /auth/2fa says how many are left (authenticator only)', async () => {
    const { user, first } = await seller();
    const r: any = await confirmItsYou(user.id, SID, { password: PASSWORD });
    await confirmItsYou(user.id, SID, { reauth_id: r.reauth_id, code: first[0] });
    await expect(getTwoFactorStatus(user.id)).resolves.toMatchObject({ method: 'totp', backup_codes_left: 7, backup_codes_total: 8 });
    const emailUser = addUser({ twoFactorEnabled: true, twoFactorMethod: 'email' });
    await expect(getTwoFactorStatus(emailUser.id)).resolves.toMatchObject({ method: 'email', backup_codes_left: 0, backup_codes_total: 0 });
  });

  it('over HTTP: 200 with the codes, logged as backup_codes_made; refusals are 400 with nothing logged', async () => {
    const { user, secret } = await seller();
    const proof = await tokenFor(user, SID, () => totpCode(secret));
    const req = (body: Row) => ({ user: { user_id: user.id, sid: SID }, body }) as unknown as Request;

    const old = fakeRes();
    await authController.newBackupCodes(req({}), old as unknown as Response);
    expect(old.statusCode).toBe(400);
    expect(old.body).toMatchObject({ success: false, error: 'Update the app to change this.' });
    expect(recordAuditEventSafe).not.toHaveBeenCalled();

    const res = fakeRes();
    await authController.newBackupCodes(req({ reauth_token: proof.token }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: 'New backup codes made' });
    expect(res.body.data.codes).toHaveLength(8);
    expect(recordAuditEventSafe).toHaveBeenCalledTimes(1);
    expect(recordAuditEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'backup_codes_made', resourceType: 'user', resourceId: user.id, userId: user.id, changes: { count: 8 } })
    );
  });
});
