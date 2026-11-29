import { randomUUID } from 'crypto';
import prisma from '../../config/prisma';
import {
  BIDDING_PAUSE_DAYS,
  MISSED_PAYMENT_FEE,
  MISSED_PAYMENT_LIMIT,
  MISSED_PAYMENT_LOOKBACK_DAYS,
} from '../order/order.service';
import { feeDueFor } from '../bidding/bidding.service';
import { applyBalanceDelta } from '../../utils/wallet-balance';
import logger from '../../utils/logger';

/**
 * Missed payments: what the buyer sees after their time to pay ran out, and the ₦5,000 fee they
 * pay from their wallet to bid again (owner's rule; bidding.service assertCanBid enforces it).
 */

const toNumber = (v: unknown) => (v == null ? 0 : Number(String(v)));
const naira = (n: number) => `₦${n.toLocaleString()}`;

export class MissedPaymentFeeError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message);
    this.name = 'MissedPaymentFeeError';
  }
}

const strikeSummary = async (userId: string) => {
  const since = new Date(Date.now() - MISSED_PAYMENT_LOOKBACK_DAYS * 24 * 3_600_000);
  const [strikes, user, feeDue] = await Promise.all([
    prisma.missedPayment.count({ where: { userId, createdAt: { gte: since } } }),
    prisma.user.findUnique({ where: { id: userId }, select: { biddingPausedUntil: true } }),
    feeDueFor(prisma, userId),
  ]);
  const paused = user?.biddingPausedUntil && user.biddingPausedUntil > new Date() ? user.biddingPausedUntil : null;
  return {
    strikes,
    strike_limit: MISSED_PAYMENT_LIMIT,
    lookback_days: MISSED_PAYMENT_LOOKBACK_DAYS,
    pause_days: BIDDING_PAUSE_DAYS,
    bidding_paused_until: paused?.toISOString() ?? null,
    /** Total unpaid fees; bidding is blocked while this is above 0. */
    fee_due: feeDue,
    fee_per_miss: MISSED_PAYMENT_FEE,
  };
};

const format = (m: any) => ({
  id: m.id,
  order_id: m.orderId,
  order_number: m.orderNumber,
  auction_id: m.auctionId,
  category_id: m.categoryId,
  gadget_title: m.gadgetTitle,
  gadget_image: m.gadgetImage,
  winning_bid: toNumber(m.winningBid),
  forfeited_amount: toNumber(m.forfeitedAmount),
  fee_amount: toNumber(m.feeAmount),
  fee_paid_at: m.feePaidAt?.toISOString() ?? null,
  auction_ended_at: m.auctionEndedAt?.toISOString() ?? null,
  created_at: m.createdAt.toISOString(),
});

export const listMissedPayments = async (userId: string) => {
  const rows = await prisma.missedPayment.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  return { items: rows.map(format), ...(await strikeSummary(userId)) };
};

export const getMissedPayment = async (userId: string, id: string) => {
  const row = await prisma.missedPayment.findFirst({ where: { id, userId } });
  if (!row) throw new Error('Not found');
  // Which number miss this was (1st, 2nd, …) within the lookback.
  const since = new Date(row.createdAt.getTime() - MISSED_PAYMENT_LOOKBACK_DAYS * 24 * 3_600_000);
  const nth = await prisma.missedPayment.count({
    where: { userId, createdAt: { gte: since, lte: row.createdAt } },
  });
  const [category, order] = await Promise.all([
    row.categoryId
      ? prisma.gadgetCategory.findUnique({ where: { id: row.categoryId }, select: { slug: true } })
      : null,
    row.orderId
      ? prisma.order.findUnique({ where: { id: row.orderId }, select: { buyerId: true, fulfillmentStatus: true } })
      : null,
  ]);
  // Did it go to the next bidder, or was the sale cancelled (nobody else bid)?
  const outcome = order && order.buyerId === userId && order.fulfillmentStatus === 'cancelled' ? 'cancelled' : 'next_bidder';
  return {
    ...format(row),
    nth,
    outcome,
    category_slug: category?.slug ?? null,
    ...(await strikeSummary(userId)),
  };
};

/**
 * Pay every unpaid missed-payment fee from the wallet, in one transaction:
 * - the wallet row is locked first, so double taps or two phones pay once;
 * - only available money counts (balance minus bid holds);
 * - one ledger row ('fee', completed) for the total, and each missed payment is marked paid
 *   with the same reference — conditionally, so a row paid in between rolls everything back.
 */
export const payFees = async (userId: string) => {
  const result = await prisma.$transaction(async tx => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM wallets WHERE user_id = ${userId}::uuid FOR UPDATE`;
    if (!locked) throw new MissedPaymentFeeError('Wallet not found', 404);

    const due = await tx.missedPayment.findMany({
      where: { userId, feeAmount: { gt: 0 }, feePaidAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, orderNumber: true, feeAmount: true },
    });
    if (!due.length) return { paid: 0, reference: null as string | null, fee_due: 0 };
    const total = due.reduce((sum, m) => sum + toNumber(m.feeAmount), 0);

    const wallet = await tx.wallet.findUnique({
      where: { id: locked.id },
      select: { balance: true, isLocked: true, bidHolds: { where: { status: 'held' }, select: { amount: true } } },
    });
    if (!wallet) throw new MissedPaymentFeeError('Wallet not found', 404);
    if (wallet.isLocked) {
      throw new MissedPaymentFeeError('Your wallet is locked. Contact support from Help.', 403, 'WALLET_LOCKED');
    }
    const held = wallet.bidHolds.reduce((sum, h) => sum + toNumber(h.amount), 0);
    const available = toNumber(wallet.balance) - held;
    if (available < total) {
      throw new MissedPaymentFeeError(
        `Add ${naira(Math.ceil(total - available))} to your wallet, then pay the ${naira(total)} fee.`,
        400,
        'INSUFFICIENT_FUNDS'
      );
    }

    const reference = `FEE-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const { balanceBefore, balanceAfter } = await applyBalanceDelta(
      tx,
      locked.id,
      -total,
      `Add money to your wallet, then pay the ${naira(total)} fee.`
    );
    await tx.walletTransaction.create({
      data: {
        walletId: locked.id,
        transactionType: 'fee',
        amount: total,
        balanceBefore,
        balanceAfter,
        reference,
        description: `Fee to bid again after missed payment (${due.map(d => d.orderNumber).join(', ')})`,
        status: 'completed',
        metadata: { purpose: 'missed_payment_fee', missed_payment_ids: due.map(d => d.id) },
      },
    });
    const marked = await tx.missedPayment.updateMany({
      where: { id: { in: due.map(d => d.id) }, feePaidAt: null },
      data: { feePaidAt: new Date(), feeReference: reference },
    });
    if (marked.count !== due.length) {
      // Someone else paid part of it in the meantime; undo this attempt rather than charge twice.
      throw new MissedPaymentFeeError('That changed while we were paying. Try again.', 409);
    }
    return { paid: total, reference, fee_due: 0 };
  });

  if (result.paid > 0) logger.info(`Missed-payment fee paid: ${naira(result.paid)} by ${userId} (${result.reference})`);
  return result;
};
