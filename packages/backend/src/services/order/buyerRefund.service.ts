import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import { applyBalanceDelta } from '../../utils/wallet-balance';
import * as paystackService from '../payment/paystack.service';

/**
 * A buyer's full refund for an order: back to the card or bank through Paystack when they paid
 * that way, otherwise into their wallet. Shared by case returns (case.service) and items that
 * failed the hub check (seller/hub.service). Callers make sure it runs once per order.
 */

/** The successful Paystack payment for this order, if they paid by card or bank. */
export const cardPaymentFor = (orderId: string) =>
  prisma.paymentTransaction.findFirst({
    where: { status: 'success', paymentGateway: 'paystack', metadata: { path: ['order_id'], equals: orderId } },
    orderBy: { updatedAt: 'desc' },
  });

/** Ask Paystack to send the whole payment back. Returns our reference for it ("PSR-…"). */
export const startCardRefund = async (gatewayReference: string, note?: string): Promise<string> => {
  const refund = await paystackService.refundTransaction(gatewayReference, note);
  return refund.id ? `PSR-${refund.id}` : `PSR-${gatewayReference}`;
};

/** Put the amount back in the buyer's wallet, with its wallet history line. */
export const creditBuyerWallet = async (
  tx: Prisma.TransactionClient,
  buyerId: string,
  amount: number,
  reference: string,
  description: string
) => {
  const wallet = await tx.wallet.findUnique({ where: { userId: buyerId } });
  if (!wallet) throw new Error('Buyer wallet not found');
  const { balanceBefore, balanceAfter } = await applyBalanceDelta(tx, wallet.id, amount);
  await tx.walletTransaction.create({
    data: {
      walletId: wallet.id,
      transactionType: 'refund',
      amount,
      balanceBefore,
      balanceAfter,
      reference,
      description,
      status: 'completed',
    },
  });
};

export class CardRefundError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
    this.name = 'CardRefundError';
  }
}

/**
 * The refund for an order the buyer paid by card or bank (admin cancel or "mark refunded", a
 * seller cancelling a paid order). Starts it at Paystack BEFORE the caller's DB transaction:
 * - claims the payment row first (`metadata.card_refund`), so two taps can't refund twice;
 * - Paystack refused: the claim is released and CardRefundError is thrown (nothing refunded);
 * - started earlier but the caller's transaction then failed: returns that same reference, so a
 *   retry just finishes the job.
 * Returns null when they didn't pay by card or bank: the caller refunds to the wallet.
 */
export const startOrderCardRefund = async (orderId: string, note: string): Promise<{ reference: string } | null> => {
  const card = await cardPaymentFor(orderId);
  if (!card?.gatewayReference) return null;

  const claimed = await prisma.$executeRaw`
    UPDATE payment_transactions
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{card_refund}',
                             jsonb_build_object('status', 'starting', 'at', now()::text))
    WHERE id = ${card.id}::uuid AND (metadata->'card_refund') IS NULL`;
  if (!claimed) {
    const row = await prisma.paymentTransaction.findUnique({ where: { id: card.id }, select: { metadata: true } });
    const prev = ((row?.metadata as Record<string, any>) || {}).card_refund;
    if (prev?.status === 'started' && typeof prev.reference === 'string') return { reference: prev.reference };
    throw new CardRefundError('A refund for this payment is already being started. Refresh in a minute.', 409);
  }

  let reference: string;
  try {
    reference = await startCardRefund(card.gatewayReference, note);
  } catch (err: any) {
    await prisma.$executeRaw`
      UPDATE payment_transactions SET metadata = metadata - 'card_refund'
      WHERE id = ${card.id}::uuid AND metadata->'card_refund'->>'status' = 'starting'`;
    throw new CardRefundError(`Paystack didn't start the refund: ${err?.message || 'unknown error'}. Nothing was refunded; try again.`);
  }
  // Started at Paystack: from here on, never release the claim (a retry reuses this reference).
  await prisma.$executeRaw`
    UPDATE payment_transactions
    SET metadata = jsonb_set(metadata, '{card_refund}',
                             jsonb_build_object('status', 'started', 'reference', ${reference}::text, 'at', now()::text))
    WHERE id = ${card.id}::uuid`;
  return { reference };
};
