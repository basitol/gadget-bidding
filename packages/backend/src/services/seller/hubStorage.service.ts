import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { alreadyNotified, createNotification } from '../notification/notification.service';
import { caseReturnOf } from '../admin/hubDesk.service';
import {
  STORAGE,
  chargeDays,
  chargeReason,
  chargedFrom,
  dayLabel,
  keptUntil,
  storageDay,
  storageStart,
  warningDue,
} from './hubStorage.logic';

/**
 * Hub storage fees and reminders (rules in hubStorage.logic.ts). Run by the job a few times an hour:
 * every item waiting at the hub for its seller gets one pending ₦1,000 seller charge per day from
 * day 8 to day 30 (unique per order and day, so running again adds nothing), and the seller is
 * reminded on day 14 and day 25. Charges come off the seller's payouts like the rider charges.
 */

const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;

const waitingSelect = {
  id: true,
  orderNumber: true,
  sellerId: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  failedChoice: true,
  failedChoiceAt: true,
  returnedToSellerAt: true,
  auction: { select: { gadget: { select: { title: true } } } },
  events: {
    where: {
      OR: [
        { kind: 'payment', status: 'refunded' },
        { kind: 'fulfillment', status: 'received_by_backoffice' },
      ],
    },
    select: { kind: true, status: true, createdAt: true },
    orderBy: { createdAt: 'asc' as const },
  },
  disputes: {
    select: { id: true, caseNumber: true, evidence: true, return: true },
    orderBy: { createdAt: 'desc' as const },
  },
};

const lastAt = (events: { kind: string; status: string; createdAt: Date }[], kind: string, status: string) =>
  events.filter(e => e.kind === kind && e.status === status).pop()?.createdAt ?? null;

export type WaitingItem = {
  orderId: string;
  orderNumber: string;
  sellerId: string;
  title: string;
  /** When it started waiting for the seller. */
  start: Date;
  /** The buyer's return it came back with, if it did. */
  disputeId: string | null;
};

/** Every item at the hub waiting for its seller to collect, and since when. */
export const waitingItems = async (where: { orderIds?: string[] } = {}): Promise<WaitingItem[]> => {
  const orders = await prisma.order.findMany({
    where: {
      sellerId: { not: null },
      ...(where.orderIds ? { id: { in: where.orderIds } } : {}),
      OR: [
        { fulfillmentStatus: 'received_by_backoffice', paymentStatus: 'refunded', returnedToSellerAt: null },
        { disputes: { some: { return: { is: { status: { in: ['received', 'refunded'] }, returnedToSellerAt: null } } } } },
      ],
    },
    select: waitingSelect,
    take: 2000,
  });
  const out: WaitingItem[] = [];
  for (const o of orders) {
    const caseReturn = caseReturnOf(o.disputes);
    const start = storageStart({
      paymentStatus: o.paymentStatus,
      fulfillmentStatus: o.fulfillmentStatus,
      failedChoice: o.failedChoice,
      failedChoiceAt: o.failedChoiceAt,
      returnedToSellerAt: o.returnedToSellerAt,
      refundedAt: lastAt(o.events, 'payment', 'refunded'),
      receivedAt: lastAt(o.events, 'fulfillment', 'received_by_backoffice'),
      caseReturn: caseReturn
        ? { method: caseReturn.method, atHubSince: caseReturn.atHubSince, returnedAt: caseReturn.returnedAt }
        : null,
    });
    if (!start || !o.sellerId) continue;
    out.push({
      orderId: o.id,
      orderNumber: o.orderNumber,
      sellerId: o.sellerId,
      title: o.auction?.gadget?.title ?? 'Your item',
      start,
      disputeId: caseReturn?.dispute_id ?? null,
    });
  }
  return out;
};

/** Add the day's charge (and any missed days) for one item. Returns how many were new. */
const chargeItem = async (item: WaitingItem, now: Date) => {
  const days = chargeDays(item.start, now);
  if (!days.length) return 0;
  const { count } = await prisma.sellerCharge.createMany({
    data: days.map(d => ({
      sellerId: item.sellerId,
      amount: STORAGE.feePerDay,
      reason: chargeReason(d.date),
      orderId: item.orderId,
      disputeId: item.disputeId,
      storageDay: new Date(`${d.date}T00:00:00.000Z`),
      status: 'pending',
    })),
    // One per order per day (seller_charges_order_storage_day_key): already charged days are skipped.
    skipDuplicates: true,
  });
  return count;
};

/** Day 14 and day 25: what it has come to, and when we may dispose of it. Push and email, once each. */
const warnItem = async (item: WaitingItem, now: Date) => {
  const due = warningDue(item.start, now);
  if (!due) return false;
  const reminder = `hub_storage_${due}`;
  if (await alreadyNotified(item.sellerId, 'fulfillment_updated', 'orderId', item.orderId, reminder)) return false;
  const day = storageDay(item.start, now);
  const soFar = chargeDays(item.start, now).length * STORAGE.feePerDay;
  const left = STORAGE.disposeAfterDays - day;
  const until = dayLabel(keptUntil(item.start));
  const since = dayLabel(chargedFrom(item.start));
  const title =
    due === STORAGE.warnOnDays[STORAGE.warnOnDays.length - 1]
      ? `${left} ${left === 1 ? 'day' : 'days'} left to collect your ${item.title}`
      : `Collect your ${item.title} from the hub`;
  const message =
    `It's been at the hub for ${day} days. Storage is ${naira(STORAGE.feePerDay)} a day since ${since} ` +
    `(${naira(soFar)} so far), taken from your payouts. After ${until} we may dispose of it.`;
  await createNotification(
    item.sellerId,
    'fulfillment_updated',
    title,
    message,
    { kind: 'order', reminder, orderId: item.orderId, storage_day: day, storage_fee: soFar },
    ['push', 'email']
  );
  return true;
};

/** The job: charge every waiting item for the days it's due, and send the reminders that are due. */
export const chargeHubStorage = async (now = new Date()) => {
  const items = await waitingItems();
  let charged = 0;
  let warned = 0;
  for (const item of items) {
    try {
      charged += await chargeItem(item, now);
      if (await warnItem(item, now)) warned++;
    } catch (err) {
      logger.error(`Hub storage for ${item.orderNumber} failed:`, err);
    }
  }
  if (charged || warned) logger.info(`Hub storage: ${charged} day(s) charged, ${warned} reminder(s) sent`);
  return { items: items.length, charged, warned };
};

/** Storage charged so far on these orders (not waived), for the hub stock page. */
export const storageChargedFor = async (orderIds: string[]) => {
  if (!orderIds.length) return new Map<string, { amount: number; days: number }>();
  const rows = await prisma.sellerCharge.groupBy({
    by: ['orderId'],
    where: { orderId: { in: orderIds }, storageDay: { not: null }, status: { not: 'waived' } },
    _sum: { amount: true },
    _count: { _all: true },
  });
  return new Map(
    rows
      .filter(r => r.orderId)
      .map(r => [r.orderId as string, { amount: Number(r._sum.amount ?? 0), days: r._count._all }])
  );
};
