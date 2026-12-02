/**
 * Proves the 6-digit code attempt limit (ROADMAP #21) against real Postgres: guesses fired at the same
 * moment, on separate pool connections, still get at most 5 comparisons, and the code is dead after.
 *
 * Throwaway database only (the URL must contain "_payment_e2e"); nothing is sent (email/SMS keys
 * blanked below, and the flows used only email @example.com addresses).
 *
 *   cd packages/backend
 *   DATABASE_URL="postgresql://$(whoami)@localhost:5432/gadget_bidding_payment_e2e" \
 *   RESEND_API_KEY= TERMII_API_KEY= EXPO_ACCESS_TOKEN= PUSH_NOTIFICATIONS_DISABLED=true REDIS_URL= \
 *   pnpm exec prisma migrate deploy && … pnpm exec ts-node --transpile-only src/scripts/code-attempts-e2e.ts
 */
import config from '../config';
import prisma, { disconnectDatabase } from '../config/prisma';
import { hashPassword } from '../utils/password';
import { MAX_CODE_ATTEMPTS, claimCodeAttempt } from '../services/auth/codeAttempts';
import {
  completeTwoFactorLogin,
  loginUser,
  startPasswordReset,
  verifyOTP,
  verifyPasswordReset,
} from '../services/auth/auth.service';
import { currentStep, generateTotpSecret, totpCode, writeTotpStore } from '../services/auth/totp';

config.email.resendApiKey = '';
config.termii.apiKey = '';
process.env.PUSH_NOTIFICATIONS_DISABLED = 'true';

const GUESSES = 12;
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
};

const tag = `code-attempts-${Date.now()}`;
const createdUsers: string[] = [];

const makeUser = async (over: Record<string, unknown> = {}) => {
  const n = createdUsers.length + 1;
  const user = await prisma.user.create({
    data: {
      phoneNumber: `+9${String(Date.now()).slice(-11)}${n}`,
      email: `${tag}-${n}@example.com`,
      fullName: 'Code Attempts E2E',
      passwordHash: await hashPassword('E2e-password-123'),
      role: 'bidder',
      isVerified: true,
      ...over,
    },
  });
  createdUsers.push(user.id);
  return user;
};

const settle = async <T>(n: number, fn: () => Promise<T>) => {
  const out = await Promise.allSettled(Array.from({ length: n }, fn));
  return {
    fulfilled: out.filter(r => r.status === 'fulfilled').length,
    messages: out.map(r => (r.status === 'rejected' ? (r.reason as Error).message : 'ok')),
  };
};
const tally = (messages: string[]) =>
  Object.entries(messages.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {}))
    .map(([k, v]) => `${v}× "${k}"`)
    .join(', ');

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!url.includes('_payment_e2e')) {
    console.error('Refusing: DATABASE_URL must point to a throwaway database containing _payment_e2e');
    process.exit(1);
  }

  // 1. The counting statement itself: 20 claims at once on one row.
  {
    const v = await prisma.userVerification.create({
      data: { verificationType: 'email', verificationCode: '123456', target: `${tag}@example.com`, expiresAt: new Date(Date.now() + 600_000) },
    });
    const claims = await Promise.all(Array.from({ length: 20 }, () => claimCodeAttempt(v.id)));
    const granted = claims.filter(Boolean).map(c => c!.attempts).sort((a, b) => a - b);
    const row = await prisma.userVerification.findUnique({ where: { id: v.id } });
    check(
      '20 simultaneous claims on one code',
      granted.length === MAX_CODE_ATTEMPTS && granted.join() === '1,2,3,4,5' && row?.attempts === MAX_CODE_ATTEMPTS,
      `${granted.length} granted (attempts ${granted.join(',')}), ${claims.length - granted.length} refused, row attempts = ${row?.attempts}`
    );
    await prisma.userVerification.delete({ where: { id: v.id } });
  }

  // 2. Password reset: 12 wrong guesses at once, then the right code.
  {
    const user = await makeUser();
    const { verification_id } = await startPasswordReset(user.email!);
    const row = await prisma.userVerification.findUnique({ where: { id: verification_id } });
    const code = row!.verificationCode!;
    const wrong = code === '000000' ? '111111' : '000000';
    const burst = await settle(GUESSES, () => verifyPasswordReset({ verification_id, otp: wrong }));
    const after = await prisma.userVerification.findUnique({ where: { id: verification_id } });
    check(
      `password reset: ${GUESSES} wrong guesses at once`,
      burst.fulfilled === 0 && after?.attempts === MAX_CODE_ATTEMPTS,
      `${tally(burst.messages)}; row attempts = ${after?.attempts}`
    );
    const right = await verifyPasswordReset({ verification_id, otp: code }).then(() => 'accepted', (e: Error) => e.message);
    check('password reset: the right code after that', right === 'Too many wrong codes. Request a new one.', right);
  }

  // 3. 2-step sign-in with an authenticator app: 12 wrong at once, then the right app code.
  {
    const secret = generateTotpSecret();
    const user = await makeUser({ twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret: writeTotpStore({ s: secret }) });
    const challenge: any = await loginUser({ identifier: user.email!, password: 'E2e-password-123' } as any);
    const live = new Set([-1, 0, 1].map(d => totpCode(secret, currentStep() + d)));
    const wrong = ['000000', '111111', '222222', '333333'].find(c => !live.has(c))!;
    const burst = await settle(GUESSES, () => completeTwoFactorLogin({ verification_id: challenge.verification_id, otp: wrong }));
    const after = await prisma.userVerification.findUnique({ where: { id: challenge.verification_id } });
    check(
      `2-step sign-in (app): ${GUESSES} wrong guesses at once`,
      burst.fulfilled === 0 && after?.attempts === MAX_CODE_ATTEMPTS,
      `${tally(burst.messages)}; challenge attempts = ${after?.attempts}`
    );
    const right = await completeTwoFactorLogin({ verification_id: challenge.verification_id, otp: totpCode(secret) }).then(
      () => 'accepted',
      (e: Error) => e.message
    );
    check('2-step sign-in (app): the right code after that', right === 'Too many wrong codes. Sign in again.', right);
    const fresh: any = await loginUser({ identifier: user.email!, password: 'E2e-password-123' } as any);
    const again = await completeTwoFactorLogin({ verification_id: fresh.verification_id, otp: totpCode(secret) }).then(
      () => 'accepted',
      (e: Error) => e.message
    );
    check('2-step sign-in (app): signing in again works (the secret was kept)', again === 'accepted', again);
  }

  // 4. The legacy phone sign-up endpoint (POST /auth/verify-otp) only takes phone sign-up codes. A
  //    password-reset code there would hand out tokens past 2-step and a suspension.
  for (const [label, over] of [
    ['2-step (app) account', { twoFactorEnabled: true, twoFactorMethod: 'totp', totpSecret: writeTotpStore({ s: generateTotpSecret() }) }],
    ['suspended account', { isActive: false }],
  ] as const) {
    const user = await makeUser(over);
    const { verification_id } = await startPasswordReset(user.email!);
    const row = await prisma.userVerification.findUnique({ where: { id: verification_id } });
    if (!row?.verificationCode) {
      check(`verify-otp refuses a password-reset code (${label})`, true, 'no reset code was issued');
      continue;
    }
    const got = await verifyOTP({ verification_id, otp: row.verificationCode } as any).then(
      () => 'tokens issued',
      (e: Error) => e.message
    );
    check(`verify-otp refuses a password-reset code (${label})`, got !== 'tokens issued', got);
  }

  // 5. …and still verifies a new account with its phone sign-up code (once).
  {
    const user = await makeUser({ isVerified: false });
    const v = await prisma.userVerification.create({
      data: { userId: user.id, verificationType: 'phone', verificationCode: '246810', expiresAt: new Date(Date.now() + 600_000) },
    });
    const first = await verifyOTP({ verification_id: v.id, otp: '246810' } as any).then(() => 'tokens issued', (e: Error) => e.message);
    const second = await verifyOTP({ verification_id: v.id, otp: '246810' } as any).then(() => 'tokens issued', (e: Error) => e.message);
    check('verify-otp: a phone sign-up code verifies a new account, once', first === 'tokens issued' && second !== 'tokens issued', `${first}; again: ${second}`);
  }
}

main()
  .then(async () => {
    await prisma.userVerification.deleteMany({ where: { OR: [{ userId: { in: createdUsers } }, { target: { startsWith: tag } }] } });
    await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUsers } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUsers } } });
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    await disconnectDatabase();
    process.exit(failed ? 1 : 0);
  })
  .catch(async error => {
    console.error(error);
    await disconnectDatabase().catch(() => {});
    process.exit(1);
  });
