import crypto from 'crypto';
import { BACKUP_CODE_COUNT } from '@gadget-bidding/shared';
import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';

/**
 * 2-step backup codes: for signing in when the authenticator app isn't to hand.
 * Eight at a time, shown once ("abcd-efgh-jk"), stored as sha256. Each works once.
 * Making new ones replaces the old set; turning 2-step off deletes them.
 */

// No 0/o, 1/l/i: easy to read off paper.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const hash = (code: string) => crypto.createHash('sha256').update(normalise(code)).digest('hex');

/** "ABCD EFGH-JK" → "abcdefghjk" */
const normalise = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

const makeCode = () => {
  const bytes = crypto.randomBytes(10);
  const raw = Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 10)}`;
};

/** Looks like a backup code rather than a 6-digit code. */
export const looksLikeBackupCode = (input: string) => normalise(input).length === 10 && !/^\d+$/.test(normalise(input));

/** A new set; the old codes stop working. Returns the codes to show once. */
export const makeBackupCodes = async (userId: string, db: Prisma.TransactionClient | typeof prisma = prisma) => {
  const codes = Array.from({ length: BACKUP_CODE_COUNT }, makeCode);
  await db.twoFactorBackupCode.deleteMany({ where: { userId } });
  await db.twoFactorBackupCode.createMany({ data: codes.map(c => ({ userId, codeHash: hash(c) })) });
  return codes;
};

export const backupCodesLeft = async (userId: string) => {
  const [left, total] = await Promise.all([
    prisma.twoFactorBackupCode.count({ where: { userId, usedAt: null } }),
    prisma.twoFactorBackupCode.count({ where: { userId } }),
  ]);
  return { left, total };
};

/** Spends a backup code. True when it was one of theirs and unused (two tabs can't both spend it). */
export const useBackupCode = async (userId: string, input: string) => {
  const spent = await prisma.twoFactorBackupCode.updateMany({
    where: { userId, codeHash: hash(input), usedAt: null },
    data: { usedAt: new Date() },
  });
  return spent.count === 1;
};

export const clearBackupCodes = (userId: string, db: Prisma.TransactionClient | typeof prisma = prisma) =>
  db.twoFactorBackupCode.deleteMany({ where: { userId } });
