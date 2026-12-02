import { Request } from 'express';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import * as paystackService from '../payment/paystack.service';
import * as auditService from '../audit/audit.service';
import { requireReauth, type ReauthProof } from '../auth/reauth.service';
import { listPayoutBanks, maskAccount } from '../seller/payoutAccount.service';
import { PAYOUT_HOLD_DAYS, pauseEndFor } from '../seller/payoutSchedule';
import { sellerPayoutsOpen } from '../wallet/wallet.service';

/**
 * A buyer's withdrawal account (owner's rule, 2026-12-02): where their wallet money goes when they
 * withdraw. It must be in their own name (the bank's name for the account has to match the name
 * on their profile), saving it needs "Confirm it's you" (password, plus the 2-step code when on),
 * and withdrawals need 2-step sign-in on and are at least ₦1,000 (wallet.controller.withdraw).
 * Changing it (not adding the first one) pauses withdrawals for PAYOUT_HOLD_DAYS, like sellers.
 * Stored in the same users.payout_* columns sellers use (a user is one or the other).
 */

export class WithdrawalAccountError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
    this.name = 'WithdrawalAccountError';
  }
}

export const MIN_WITHDRAWAL = 1000;

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2);

/**
 * Is the bank's name for the account this person? Two of their name's words must be in it (or
 * the one word, if their name has only one), in any order: banks often add a middle name or put
 * the surname first ("QUADRI ABDULBASIT OLAITAN" for "Abdulbasit Quadri").
 */
export const personalNameMatches = (accountName: string, fullName: string): boolean => {
  const account = new Set(words(accountName));
  const mine = [...new Set(words(fullName))];
  if (!account.size || !mine.length) return false;
  const hits = mine.filter(w => account.has(w)).length;
  return hits >= Math.min(2, mine.length);
};

const loadBuyer = (userId: string) =>
  prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      fullName: true,
      twoFactorEnabled: true,
      payoutsPausedUntil: true,
      payoutBankCode: true,
      payoutBankName: true,
      payoutAccountNumber: true,
      payoutAccountName: true,
      payoutAccountAddedAt: true,
    },
  });
type BuyerRow = NonNullable<Awaited<ReturnType<typeof loadBuyer>>>;

const accountOf = (u: BuyerRow) =>
  u.payoutBankCode && u.payoutAccountNumber && u.payoutAccountName
    ? {
        bankCode: u.payoutBankCode,
        bankName: u.payoutBankName || 'Your bank',
        accountNumber: u.payoutAccountNumber,
        accountName: u.payoutAccountName,
        addedAt: u.payoutAccountAddedAt,
      }
    : null;

const mustBeBuyer = async (userId: string) => {
  const u = await loadBuyer(userId);
  if (!u) throw new WithdrawalAccountError('Account not found', 404);
  if (u.role !== 'bidder') throw new WithdrawalAccountError('This is for buyer accounts.', 403);
  return u;
};

const pausedUntil = (u: BuyerRow, now = new Date()) =>
  u.payoutsPausedUntil && u.payoutsPausedUntil > now ? u.payoutsPausedUntil : null;

/** GET /me/withdrawal-account: the saved account (masked) and what's needed before withdrawing. */
export const getWithdrawalAccount = async (userId: string) => {
  const u = await mustBeBuyer(userId);
  const account = accountOf(u);
  return {
    account: account ? maskAccount(account) : null,
    your_name: u.fullName ?? null,
    two_step_enabled: u.twoFactorEnabled,
    min_amount: MIN_WITHDRAWAL,
    hold_days: PAYOUT_HOLD_DAYS,
    withdrawals_paused_until: pausedUntil(u)?.toISOString() ?? null,
    /** Withdrawals go out by themselves (Paystack). Off: the app says they aren't open yet. */
    open: sellerPayoutsOpen(),
  };
};

/** For POST /wallet/withdraw: the full account, 2-step and the pause. */
export const getWithdrawalReadiness = async (userId: string) => {
  const u = await mustBeBuyer(userId);
  return { account: accountOf(u), twoStepEnabled: u.twoFactorEnabled, pausedUntil: pausedUntil(u) };
};

const resolveName = async (bank: { code: string; name: string }, accountNumber: string) => {
  try {
    const r = await paystackService.resolveAccountNumber(accountNumber, bank.code);
    return r.account_name?.trim() || '';
  } catch (error) {
    const reason = (error as Error).message || '';
    if (/limit|too many|timeout|timed out|network|unavailable|ECONN|socket/i.test(reason)) {
      throw new WithdrawalAccountError(
        `We couldn't check that account with ${bank.name} just now. Try again in a few minutes.`,
        503,
        'BANK_CHECK_UNAVAILABLE'
      );
    }
    return '';
  }
};

const findBank = async (bankCode: string) => {
  const banks = await listPayoutBanks();
  if (!banks.length) throw new WithdrawalAccountError("We couldn't reach the banks just now. Try again in a minute.", 503, 'BANKS_UNAVAILABLE');
  const bank = banks.find(b => b.code === bankCode);
  if (!bank) throw new WithdrawalAccountError('Pick your bank from the list.', 400, 'UNKNOWN_BANK');
  return bank;
};

/** GET /me/withdrawal-account/check?bank_code&account_number: the bank's name for it, and whether it's theirs. */
export const checkWithdrawalAccount = async (userId: string, input: { bankCode: string; accountNumber: string }) => {
  const u = await mustBeBuyer(userId);
  const bank = await findBank(input.bankCode);
  const name = await resolveName(bank, input.accountNumber);
  if (!name) {
    throw new WithdrawalAccountError(`We couldn't find that account at ${bank.name}. Check the number.`, 422, 'ACCOUNT_NOT_FOUND');
  }
  return {
    bank_code: bank.code,
    bank_name: bank.name,
    account_name: name,
    matches: personalNameMatches(name, u.fullName ?? ''),
    your_name: u.fullName ?? null,
  };
};

/** PUT /me/withdrawal-account { bank_code, account_number, reauth_token } */
export const setWithdrawalAccount = async (
  userId: string,
  input: { bankCode: string; accountNumber: string },
  proof: ReauthProof,
  req?: Request
) => {
  const u = await mustBeBuyer(userId);
  await requireReauth(userId, proof, 'Update the app to change this.');
  if (!/^\d{10}$/.test(input.accountNumber)) throw new WithdrawalAccountError('Account numbers are 10 digits.');
  const bank = await findBank(input.bankCode);
  const name = await resolveName(bank, input.accountNumber);
  if (!name) {
    throw new WithdrawalAccountError(`We couldn't find that account at ${bank.name}. Check the number.`, 422, 'ACCOUNT_NOT_FOUND');
  }
  if (!personalNameMatches(name, u.fullName ?? '')) {
    throw new WithdrawalAccountError(
      `This account is in the name ${name}. Withdrawals can only go to an account in your name${u.fullName ? `, ${u.fullName}` : ''}.`,
      422,
      'NAME_MISMATCH'
    );
  }
  const before = accountOf(u);
  const same = !!before && before.bankCode === bank.code && before.accountNumber === input.accountNumber;
  // Changing it (not the first one, not the same one again) pauses withdrawals for safety.
  const pauseUntil = before && !same ? pauseEndFor() : null;
  await prisma.user.update({
    where: { id: userId },
    data: {
      payoutBankCode: bank.code,
      payoutBankName: bank.name,
      payoutAccountNumber: input.accountNumber,
      payoutAccountName: name,
      ...(same ? {} : { payoutAccountAddedAt: new Date() }),
      ...(pauseUntil ? { payoutsPausedUntil: pauseUntil } : {}),
      updatedAt: new Date(),
    },
  });
  auditService.recordAuditEventSafe({
    req,
    userId,
    action: before ? 'withdrawal_account_changed' : 'withdrawal_account_added',
    resourceType: 'user',
    resourceId: userId,
    changes: { bank_name: bank.name, account_last4: input.accountNumber.slice(-4) },
  });
  logger.info(`Buyer ${userId} ${before ? 'changed' : 'added'} their withdrawal account (${bank.name})`);
  return {
    ...maskAccount({ bankCode: bank.code, bankName: bank.name, accountNumber: input.accountNumber, accountName: name, addedAt: new Date() }),
    withdrawals_paused_until: pauseUntil?.toISOString() ?? null,
  };
};
