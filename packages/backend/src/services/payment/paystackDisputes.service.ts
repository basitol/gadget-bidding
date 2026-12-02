import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import logger from '../../utils/logger';
import * as notificationService from '../notification/notification.service';

/**
 * Paystack refund and chargeback events. Each one is recorded on the original payment's row
 * (`payment_transactions.metadata.refund_event` / `.chargeback`) and the team is told. Nothing
 * here moves money:
 * - `refund.failed`: the buyer hasn't got their money back. Someone sends it again in Paystack
 *   or pays it to their wallet.
 * - `charge.dispute.*` (a chargeback): while it's open, the order's seller payout is held if it
 *   hasn't gone yet, and it can't be released (by hand or by closing a case). The team answers it
 *   in Paystack and decides the payout once it's resolved.
 * Paystack repeats events, so the payment row is locked and compared first: each change applies once.
 */

type Json = Record<string, unknown>;
type Tx = Prisma.TransactionClient;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const naira = (n: number | null) => (n == null || !Number.isFinite(n) ? 'the payment' : `₦${n.toLocaleString('en-NG')}`);

/* ---------------- Reading the events (pure, tested) ---------------- */

export type RefundEvent = {
  /** Our charge's reference (what we refunded). */
  reference: string | null;
  refundId: string | null;
  status: string;
};

export const readRefundEvent = (event: string, data: Json): RefundEvent => ({
  reference: str(data.transaction_reference) ?? str(obj(data.transaction).reference),
  refundId: str(data.id) ?? str(data.refund_reference),
  status: (str(data.status) ?? event.replace(/^refund\./, '')).toLowerCase(),
});

export type Chargeback = {
  id: string | null;
  /** Our charge's reference (what the buyer's bank is disputing). */
  reference: string | null;
  status: string | null;
  resolution: string | null;
  dueAt: string | null;
};

export const readChargeback = (data: Json): Chargeback => ({
  id: str(data.id),
  reference: str(obj(data.transaction).reference) ?? str(data.transaction_reference),
  status: str(data.status)?.toLowerCase() ?? null,
  resolution: str(data.resolution)?.toLowerCase() ?? null,
  dueAt: str(data.due_at) ?? str(data.dueAt),
});

/**
 * Where a chargeback stands. "declined" means the bank turned the buyer's claim down (we keep
 * the money); any other resolution means the buyer got it back.
 */
export const chargebackOutcome = (c: Pick<Chargeback, 'status' | 'resolution'>): 'open' | 'won' | 'lost' => {
  if (!c.resolution && c.status !== 'resolved') return 'open';
  return c.resolution === 'declined' ? 'won' : 'lost';
};

/* ---------------- Shared ---------------- */

/** The payment row for a Paystack reference, locked for the rest of the transaction. */
const lockPayment = async (tx: Tx, reference: string) => {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM payment_transactions WHERE gateway_reference = ${reference} FOR UPDATE`;
  return rows[0] ? tx.paymentTransaction.findUnique({ where: { id: rows[0].id } }) : null;
};

const orderIdOf = (meta: Json) => {
  const id = str(meta.order_id);
  return id && UUID_RE.test(id) ? id : null;
};

/** What the payment was for, in a few words, for the team's alert. */
const whatFor = (meta: Json, orderNumber: string | null, reference: string) =>
  orderNumber
    ? `order ${orderNumber}`
    : meta.purpose === 'card_verification'
      ? `a card check (${reference})`
      : meta.purpose === 'wallet_funding' || meta.type === 'wallet_funding'
        ? `a wallet top-up (${reference})`
        : `payment ${reference}`;

const alertTeam = (title: string, message: string, data: Json) =>
  notificationService
    .notifyAdmins('payment_failed', title, message, data)
    .catch(err => logger.error(`Failed to alert admins: ${title}`, err));

/* ---------------- Refunds ---------------- */

/** refund.failed / refund.processed (pending and processing are only logged). */
export const handleRefundEvent = async (event: string, data: Json): Promise<{ recorded: boolean }> => {
  const r = readRefundEvent(event, data);
  if (!r.reference) {
    logger.warn(`Paystack ${event} without a transaction reference`);
    return { recorded: false };
  }
  if (r.status !== 'failed' && r.status !== 'processed') {
    logger.info(`Paystack ${event} for ${r.reference}: ${r.status}`);
    return { recorded: false };
  }

  const res = await prisma.$transaction(async tx => {
    const row = await lockPayment(tx, r.reference!);
    if (!row) return { row: null, fresh: true };
    const meta = obj(row.metadata);
    const prev = obj(meta.refund_event);
    if (prev.status === r.status && (prev.refund_id ?? null) === r.refundId) return { row, fresh: false };
    await tx.paymentTransaction.update({
      where: { id: row.id },
      data: {
        metadata: {
          ...meta,
          refund_event: { status: r.status, refund_id: r.refundId, at: new Date().toISOString() },
        } as Prisma.InputJsonValue,
        updatedAt: new Date(),
      },
    });
    return { row, fresh: true };
  });

  if (!res.fresh) return { recorded: false };
  if (r.status === 'processed') {
    logger.info(`Paystack refund processed for ${r.reference}`);
    return { recorded: !!res.row };
  }

  const meta = obj(res.row?.metadata);
  const orderId = orderIdOf(meta);
  const order = orderId
    ? await prisma.order.findUnique({ where: { id: orderId }, select: { orderNumber: true } })
    : null;
  const amount = res.row ? Number(res.row.amount) : null;
  logger.warn(`Paystack refund FAILED for ${r.reference} (${order?.orderNumber ?? 'no order'})`);
  alertTeam(
    'A refund failed at Paystack',
    `Paystack couldn't send back ${naira(amount)} for ${whatFor(meta, order?.orderNumber ?? null, r.reference)}${
      res.row ? '' : ' (we have no record of that payment)'
    }. The buyer hasn't got it. Send it again in Paystack or pay it to their wallet.`,
    { orderId, orderNumber: order?.orderNumber ?? null, reference: r.reference, route: '/refunds' }
  );
  return { recorded: !!res.row };
};

/* ---------------- Chargebacks ---------------- */

/** What we did when the bank decided (owner's rule, 2026-12-02). */
type ResolvedAction = 'payout_released' | 'absorbed' | 'order_refunded' | 'none';

/**
 * Once the bank decides, by what we can prove:
 * - delivered AND confirmed (by the buyer or the 48-hour auto-confirm): the seller did nothing
 *   wrong. Won or lost, a payout we held goes back to the 6 pm run (unless a case holds it).
 *   Lost = we take the loss ('absorbed'; the caller suspends the buyer).
 * - lost and NOT delivered and confirmed: the buyer's claim stands. The order is marked refunded
 *   (no wallet credit: their bank already gave it back), cancelled if it never arrived, and the
 *   seller's payout stays held ('order_refunded').
 * Runs inside the chargeback's transaction, with the order row locked.
 */
const settleDecided = async (
  tx: Tx,
  orderId: string,
  o: { paymentStatus: string | null; fulfillmentStatus: string | null; buyerConfirmedAt: Date | null; payoutStatus: string | null; payoutBatchId: string | null },
  outcome: 'won' | 'lost',
  weHeld: boolean
): Promise<ResolvedAction> => {
  const proven = o.fulfillmentStatus === 'delivered' && !!o.buyerConfirmedAt;
  if (proven) {
    const cases = await tx.dispute.count({
      where: { orderId, OR: [{ status: { in: ['open', 'investigating'] } }, { outcome: 'refund' }] },
    });
    let released = false;
    if (weHeld && o.payoutStatus === 'held' && !o.payoutBatchId && !cases && o.paymentStatus === 'paid') {
      await tx.order.update({ where: { id: orderId }, data: { payoutStatus: 'ready', updatedAt: new Date() } });
      released = true;
    }
    if (outcome === 'lost') return 'absorbed';
    return released ? 'payout_released' : 'none';
  }
  if (outcome === 'won') return 'none';
  if (o.paymentStatus !== 'paid' || o.payoutStatus === 'paid' || o.payoutStatus === 'sending' || o.payoutBatchId) return 'none';
  await tx.order.update({
    where: { id: orderId },
    data: {
      paymentStatus: 'refunded',
      payoutStatus: 'held',
      ...(o.fulfillmentStatus === 'delivered' ? {} : { fulfillmentStatus: 'cancelled' }),
      updatedAt: new Date(),
    },
  });
  return 'order_refunded';
};


/** charge.dispute.create / .remind / .resolve */
export const handleChargebackEvent = async (event: string, data: Json): Promise<{ recorded: boolean }> => {
  const c = readChargeback(data);
  if (!c.reference) {
    logger.warn(`Paystack ${event} without a transaction reference`);
    return { recorded: false };
  }
  const outcome = chargebackOutcome(c);
  const key = `${event}:${c.status ?? ''}:${c.resolution ?? ''}`;

  const res = await prisma.$transaction(async tx => {
    const row = await lockPayment(tx, c.reference!);
    if (!row) return null;
    const meta = obj(row.metadata);
    const prev = obj(meta.chargeback);
    if (prev.last === key && (prev.id ?? null) === c.id) return { row, fresh: false as const };

    const orderId = orderIdOf(meta);
    let order: {
      orderNumber: string;
      payoutStatus: string | null;
      payoutBatchId: string | null;
      paymentStatus: string | null;
      fulfillmentStatus: string | null;
      buyerConfirmedAt: Date | null;
      buyerId: string | null;
      sellerId: string | null;
    } | null = null;
    let heldNow = false;
    let action: ResolvedAction | null = null;
    // Only the first time it's decided (Paystack repeats the resolve event).
    const newlyDecided = outcome !== 'open' && prev.outcome !== outcome;
    if (orderId) {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          orderNumber: true,
          payoutStatus: true,
          payoutBatchId: true,
          paymentStatus: true,
          fulfillmentStatus: true,
          buyerConfirmedAt: true,
          buyerId: true,
          sellerId: true,
        },
      });
      // While the bank is deciding, the seller's money stays here (if it hasn't gone already).
      if (
        outcome === 'open' &&
        order &&
        !order.payoutBatchId &&
        ['pending', 'ready'].includes(order.payoutStatus || 'pending')
      ) {
        await tx.order.update({ where: { id: orderId }, data: { payoutStatus: 'held', updatedAt: new Date() } });
        heldNow = true;
      }
      if (order && newlyDecided) {
        action = await settleDecided(tx, orderId, order, outcome as 'won' | 'lost', prev.payout_held === true);
      }
    }

    const now = new Date().toISOString();
    await tx.paymentTransaction.update({
      where: { id: row.id },
      data: {
        metadata: {
          ...meta,
          chargeback: {
            id: c.id,
            status: c.status,
            resolution: c.resolution,
            outcome,
            due_at: c.dueAt ?? prev.due_at ?? null,
            opened_at: prev.opened_at ?? now,
            resolved_at: outcome === 'open' ? null : (prev.resolved_at ?? now),
            // Did we hold the payout for it?
            payout_held: prev.payout_held === true || heldNow,
            // What we did when the bank decided (see settleDecided).
            action: action ?? prev.action ?? null,
            last: key,
          },
        } as Prisma.InputJsonValue,
        updatedAt: new Date(),
      },
    });
    return { row, fresh: true as const, first: !prev.last, orderId, order, heldNow, heldBefore: prev.payout_held === true, action };
  });

  if (!res) {
    logger.warn(`Paystack ${event} for unknown payment ${c.reference}`);
    alertTeam(
      'Chargeback on a payment we have no record of',
      `A buyer's bank is disputing payment ${c.reference}. Check it in Paystack.`,
      { reference: c.reference, route: '/payments' }
    );
    return { recorded: false };
  }
  if (!res.fresh) return { recorded: false };

  const meta = obj(res.row.metadata);
  const amount = Number(res.row.amount);
  const what = whatFor(meta, res.order?.orderNumber ?? null, c.reference);
  const due = c.dueAt ? new Date(c.dueAt) : null;
  const by =
    due && !Number.isNaN(due.getTime())
      ? ` by ${due.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' })}`
      : '';
  const payout = res.order?.payoutStatus;
  const payoutLine = res.heldNow
    ? " We've held the seller's payout."
    : res.order && (payout === 'paid' || payout === 'sending' || res.order.payoutBatchId)
      ? " The seller's payout has already gone."
      : '';
  const link = { orderId: res.orderId, orderNumber: res.order?.orderNumber ?? null, reference: c.reference, route: res.orderId ? '/payouts' : '/payments' };

  logger.warn(`Paystack ${event} for ${c.reference} (${what}): ${outcome}`);
  if (outcome === 'open') {
    alertTeam(
      res.first ? 'Chargeback opened' : 'Chargeback reminder',
      `A buyer's bank is disputing ${naira(amount)} for ${what}.${payoutLine} Answer it in Paystack${by}.`,
      link
    );
  } else if (outcome === 'won') {
    alertTeam(
      'Chargeback won',
      `The bank turned down the dispute on ${naira(amount)} for ${what}.${
        res.action === 'payout_released'
          ? " The seller's payout is back in the next 6 pm run."
          : res.heldBefore
            ? " The seller's payout is still held (the order isn't delivered and confirmed, or a case is open)."
            : ''
      }`,
      link
    );
  } else if (res.action === 'absorbed') {
    // Delivered and confirmed: the buyer had the item. We take the loss, the seller is paid.
    alertTeam(
      'Chargeback lost: we take the loss',
      `The bank gave ${naira(amount)} for ${what} back to the buyer, but the item was delivered and confirmed. The seller is paid as normal${
        res.heldBefore ? ' (their payout is back in the next 6 pm run)' : ''
      } and the buyer's account is suspended (Chargeback after delivery). Restore them on their page if that's wrong.`,
      link
    );
    if (res.order?.buyerId) {
      const { suspendForChargeback } = await import('../admin/people.service');
      await suspendForChargeback(res.order.buyerId, res.order.orderNumber).catch((err: unknown) =>
        logger.error(`Couldn't suspend the buyer after a lost chargeback on ${res.order?.orderNumber}:`, err)
      );
    }
  } else if (res.action === 'order_refunded') {
    // Not delivered and confirmed: the buyer's claim stands. The order is void, the seller isn't paid.
    alertTeam(
      'Chargeback lost: order refunded',
      `The bank gave ${naira(amount)} for ${what} back to the buyer. The item wasn't delivered and confirmed, so the order is marked refunded and the seller won't be paid for it.${
        res.order && ['sent_to_backoffice', 'received_by_backoffice'].includes(res.order.fulfillmentStatus ?? '')
          ? ' The item is at the hub: hand it back to the seller.'
          : res.order?.fulfillmentStatus === 'shipped'
            ? ' The item is out with the rider: bring it back for the seller.'
            : ''
      }`,
      link
    );
    if (res.order?.sellerId) {
      notificationService
        .createNotification(
          res.order.sellerId,
          'fulfillment_updated',
          `Order ${res.order.orderNumber} was cancelled`,
          `The buyer's bank took the payment back before the item was delivered, so this sale is cancelled and there's no payout for it. If the item is with us, we'll contact you to return it.`,
          { orderId: res.orderId, orderNumber: res.order.orderNumber, kind: 'chargeback_cancelled' },
          ['push']
        )
        .catch(err => logger.error('Chargeback seller alert failed:', err));
    }
  } else {
    alertTeam(
      'Chargeback lost',
      `The bank gave ${naira(amount)} for ${what} back to the buyer.${
        res.order?.payoutStatus === 'paid' || res.order?.payoutBatchId
          ? " The seller's payout had already gone: decide whether to charge it back."
          : ' Check the order in Paystack and on its page.'
      }`,
      link
    );
  }
  return { recorded: true };
};

/** Is a chargeback open on this order's payment? (Then its payout can't be released.) */
export const hasOpenChargeback = async (tx: Tx | typeof prisma, orderId: string): Promise<boolean> => {
  const rows = await tx.$queryRaw<Array<{ n: bigint }>>`
    SELECT COUNT(*)::bigint AS n FROM payment_transactions
    WHERE metadata->>'order_id' = ${orderId} AND metadata->'chargeback'->>'outcome' = 'open'`;
  return Number(rows[0]?.n ?? 0) > 0;
};

/** Of these orders, the ones with an open chargeback. */
export const ordersWithOpenChargeback = async (orderIds: string[]): Promise<Set<string>> => {
  if (!orderIds.length) return new Set();
  const rows = await prisma.$queryRaw<Array<{ order_id: string }>>`
    SELECT DISTINCT metadata->>'order_id' AS order_id FROM payment_transactions
    WHERE metadata->>'order_id' IN (${Prisma.join(orderIds)}) AND metadata->'chargeback'->>'outcome' = 'open'`;
  return new Set(rows.map(r => r.order_id));
};
