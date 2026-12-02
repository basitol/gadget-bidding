import { BID_COMMITMENT_AMOUNT, PLATFORM_FEE_TIERS } from '@gadget-bidding/shared';
import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import config from '../../config';
import {
  BIDDING_PAUSE_DAYS,
  CONFIRM_WINDOW_HOURS,
  DROPOFF_RULE,
  dropoffDueOf,
  inspectionPassed,
  MISSED_PAYMENT_LIMIT,
  MISSED_PAYMENT_LOOKBACK_DAYS,
  OFFER_WINDOW_HOURS,
  ORDER_PAYMENT_EXPIRY_HOURS,
} from '../order/order.service';
import { RETURN_WINDOW_DAYS } from '../buyer/case.service';
import { sellerCode } from '../buyer/sellerSummary.service';
import {
  REVIEW_QUEUES,
  REVIEW_TARGET_HOURS,
  dueSoonBefore,
  hubCheckWaitingSince,
  overdueBefore,
  queueSummary,
  REVIEW_QUEUE_INFO,
  reviewDueAt,
  targetLabel,
  type ReviewQueue,
  type ReviewQueueSummary,
} from './reviewTargets';

/**
 * The admin Overview: headline numbers, the queues (sidebar and rail counts), 30 days of
 * daily sales / bids / sign-ups for the chart, and everything that needs someone's attention.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TZ = 'Africa/Lagos';
const SERIES_DAYS = 30;

/** How long each queue should take (reviewTargets.ts is the one source; kept here for old imports). */
export { REVIEW_TARGET_HOURS };

const toNumber = (v: unknown) => (v == null ? 0 : Number(String(v)));
const OPEN_DISPUTE = ['open', 'investigating'];

/** 00:00 today in Lagos, as a Date. */
const startOfLagosDay = (offsetDays = 0) => {
  const lagos = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  const shift = Math.round((Date.now() - lagos.getTime()) / 60_000) * 60_000;
  lagos.setHours(0, 0, 0, 0);
  return new Date(lagos.getTime() + shift + offsetDays * DAY);
};

/**
 * One admin page load used to fire ~22 queries at once, enough to take every connection in the
 * pool while buyers waited. Each load now runs at most this many at a time (its own limiter), and
 * the queue counts are one statement.
 */
const LOAD_PARALLEL = 3;

type Run = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs the tasks given to it at most `size` at a time; the rest wait their turn, in order. */
const limiter = (size: number): Run => {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async task => {
    if (active < size) active++;
    else await new Promise<void>(resolve => waiting.push(resolve)); // slot handed over below
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
};

/**
 * What each review queue is waiting on, and since when (reviewTargets.ts says when that's late).
 * Timestamps are UTC wall-clock TIMESTAMP columns; the pool's session is UTC, so they compare
 * with the Date cut-offs passed in.
 */
const REVIEW_WAITING: Record<ReviewQueue, Prisma.Sql> = {
  // Sent, the fix sent, or a second review asked for: whichever came last.
  kyb: Prisma.sql`SELECT GREATEST(submitted_at, resubmitted_at, second_review_requested_at) AS since
    FROM seller_applications WHERE status = 'in_review'`,
  // A pending listing's updated_at is when it was (last) sent for review.
  listing: Prisma.sql`SELECT updated_at AS since FROM gadgets WHERE status = 'pending'`,
  // At the hub and not checked yet (or a second check asked for): from check-in, or the ask.
  hub: Prisma.sql`SELECT CASE
        WHEN o.inspection IS NULL OR o.inspection = 'null'::jsonb THEN COALESCE(
          (SELECT max(e.created_at) FROM order_events e
            WHERE e.order_id = o.id AND e.kind = 'fulfillment' AND e.status = 'received_by_backoffice'),
          o.updated_at)
        ELSE o.second_check_at END AS since
    FROM orders o
    WHERE o.fulfillment_status = 'received_by_backoffice' AND o.payment_status = 'paid'
      AND (o.inspection IS NULL OR o.inspection = 'null'::jsonb
        OR (o.second_check_at IS NOT NULL
          AND ((o.inspection->>'at')::timestamptz AT TIME ZONE 'UTC') <= o.second_check_at))`,
  dispute: Prisma.sql`SELECT created_at AS since FROM disputes WHERE status = ANY(${OPEN_DISPUTE}::text[])`,
};

type QueueRow = {
  kyb: number;
  listing: number;
  hub: number;
  disputes: number;
  live: number;
  payouts_ready: number;
  unread: number;
  reports: number;
  kyb_overdue: number;
  listing_overdue: number;
  hub_overdue: number;
  disputes_overdue: number;
};

/** Sidebar and rail counts, and how many in each review queue are past their target. One statement (one connection): every open admin tab polls this. */
export const getQueueCounts = async (adminId?: string, now = new Date()) => {
  const late = (q: ReviewQueue) =>
    Prisma.sql`(SELECT count(*) FROM (${REVIEW_WAITING[q]}) w WHERE w.since < ${overdueBefore(q, now)})::int`;
  const [c] = await prisma.$queryRaw<QueueRow[]>`
    SELECT
      (SELECT count(*) FROM users WHERE role = 'seller' AND seller_kyb_status = 'pending')::int AS kyb,
      (SELECT count(*) FROM gadgets WHERE status = 'pending')::int AS listing,
      (SELECT count(*) FROM orders
        WHERE fulfillment_status = 'received_by_backoffice' AND payment_status = 'paid')::int AS hub,
      (SELECT count(*) FROM disputes WHERE status = ANY(${OPEN_DISPUTE}::text[]))::int AS disputes,
      (SELECT count(*) FROM auctions WHERE status = 'active')::int AS live,
      -- 6 pm payouts waiting for our team to send by hand (while live payouts are off).
      (SELECT count(*) FROM seller_payouts WHERE status = 'sending' AND transfer_code IS NULL)::int AS payouts_ready,
      (SELECT count(*) FROM notifications
        WHERE user_id = ${adminId ?? null}::uuid AND is_read = false)::int AS unread,
      (SELECT count(*) FROM listing_reports WHERE status = 'open')::int AS reports,
      ${late('kyb')} AS kyb_overdue,
      ${late('listing')} AS listing_overdue,
      ${late('hub')} AS hub_overdue,
      ${late('dispute')} AS disputes_overdue`;
  return {
    kyb: c.kyb,
    listing_review: c.listing,
    inspection_hub: c.hub,
    disputes: c.disputes,
    live_auctions: c.live,
    payouts_ready: c.payouts_ready,
    unread_notifications: c.unread,
    listing_reports: c.reports,
    /** Past their review target (REVIEW_TARGET_HOURS), per queue. */
    overdue: {
      kyb: c.kyb_overdue,
      listing_review: c.listing_overdue,
      inspection_hub: c.hub_overdue,
      disputes: c.disputes_overdue,
    },
    /** The targets those are counted against, in hours. */
    targets: REVIEW_TARGET_HOURS,
  };
};

type ReviewRow = { queue: ReviewQueue; waiting: number; overdue: number; due_soon: number; oldest: Date | null };

/**
 * Each review queue against its target: how many are waiting, overdue and due soon, and when the
 * longest-waiting one is due. One statement.
 */
export const getReviewTargets = async (now = new Date()): Promise<ReviewQueueSummary[]> => {
  const part = (q: ReviewQueue) => Prisma.sql`
    SELECT ${q}::text AS queue,
           count(*)::int AS waiting,
           count(*) FILTER (WHERE w.since < ${overdueBefore(q, now)})::int AS overdue,
           count(*) FILTER (WHERE w.since >= ${overdueBefore(q, now)} AND w.since < ${dueSoonBefore(q, now)})::int AS due_soon,
           min(w.since) AS oldest
    FROM (${REVIEW_WAITING[q]}) w`;
  const rows = await prisma.$queryRaw<ReviewRow[]>`${Prisma.join(REVIEW_QUEUES.map(part), ' UNION ALL ')}`;
  const byQueue = new Map(rows.map(r => [r.queue, r]));
  return REVIEW_QUEUES.map(q => {
    const r = byQueue.get(q);
    return queueSummary(q, { waiting: r?.waiting ?? 0, overdue: r?.overdue ?? 0, due_soon: r?.due_soon ?? 0, oldest_from: r?.oldest ?? null });
  });
};

type AttentionItem = {
  id: string;
  kind: 'kyb' | 'listing' | 'dispute' | 'hub' | 'payouts';
  queue: string;
  title: string;
  sub: string;
  due_at: string | null;
  route: string;
};

const dueFrom = (from: Date | null | undefined, hours: number) =>
  new Date((from ?? new Date()).getTime() + hours * HOUR).toISOString();

const money = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;

/** Where an order at the hub is with its check. */
const hubStep = (inspection: unknown) => {
  if (!inspection) return 'waiting for the check';
  if (inspectionPassed(inspection)) return 'passed the check, ready to leave';
  const i = inspection as { passed?: number; total?: number };
  return `didn't pass the check (${i.passed ?? 0} of ${i.total ?? 0})`;
};

/** Everything waiting on our team, soonest due first. */
export const getAttention = async (limit = 50, run: Run = limiter(LOAD_PARALLEL)) => {
  const [sellers, gadgets, disputes, hubOrders, payouts, awaitingDropoff] = await Promise.all([
    // Seller checks: applications waiting for us (the fix or a second review restarts the clock).
    run(() => prisma.sellerApplication.findMany({
      where: { status: 'in_review' },
      select: {
        id: true,
        businessName: true,
        ownerName: true,
        submittedAt: true,
        resubmittedAt: true,
        secondReviewRequestedAt: true,
        createdAt: true,
      },
      orderBy: { submittedAt: 'asc' },
      take: limit,
    })),
    // A pending listing's updated_at is when it was (last) sent for review.
    run(() => prisma.gadget.findMany({
      where: { status: 'pending' },
      select: { id: true, title: true, brand: true, createdAt: true, updatedAt: true, seller: { select: { businessName: true, fullName: true } } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    })),
    run(() => prisma.dispute.findMany({
      where: { status: { in: OPEN_DISPUTE } },
      select: {
        id: true,
        caseNumber: true,
        description: true,
        createdAt: true,
        order: { select: { orderNumber: true, auction: { select: { gadget: { select: { title: true } } } } } },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    })),
    run(() => prisma.order.findMany({
      where: { fulfillmentStatus: 'received_by_backoffice', paymentStatus: 'paid' },
      select: {
        id: true,
        orderNumber: true,
        updatedAt: true,
        inspection: true,
        secondCheckAt: true,
        paymentStatus: true,
        fulfillmentStatus: true,
        auction: { select: { gadget: { select: { title: true } } } },
        events: { where: { kind: 'fulfillment', status: 'received_by_backoffice' }, select: { createdAt: true }, take: 1, orderBy: { createdAt: 'desc' } },
      },
      take: limit,
    })),
    run(() => prisma.sellerPayout.aggregate({
      where: { status: 'sending', transferCode: null },
      _sum: { amount: true },
      _count: true,
    })),
    // Paid, but the seller hasn't brought it to the hub yet (overdue ones are picked out below).
    run(() => prisma.order.findMany({
      where: { paymentStatus: 'paid', fulfillmentStatus: { in: ['pending', 'processing'] } },
      select: {
        id: true,
        orderNumber: true,
        sellerId: true,
        paymentStatus: true,
        fulfillmentStatus: true,
        auction: { select: { gadget: { select: { title: true } } } },
        events: { where: { kind: 'payment', status: 'paid' }, select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      },
      take: 200,
    })),
  ]);

  // Sellers who missed the drop-off deadline (6 pm the next working day after payment).
  const nowMs = Date.now();
  const overdueDropoffs = awaitingDropoff
    .map(o => ({ o, due: dropoffDueOf(o) }))
    .filter((x): x is { o: (typeof awaitingDropoff)[number]; due: Date } => !!x.due && x.due.getTime() < nowMs)
    .slice(0, limit);

  const items: AttentionItem[] = [
    ...sellers.map(a => {
      // Whichever came last: sent, the fix sent, or a second review asked for.
      const [last] = (
        [
          [a.secondReviewRequestedAt, 'Second review asked for'],
          [a.resubmittedAt, 'Fix sent'],
          [a.submittedAt, 'Business verification'],
        ] as [Date | null, string][]
      )
        .filter((x): x is [Date, string] => !!x[0])
        .sort((x, y) => y[0].getTime() - x[0].getTime());
      return {
        id: `kyb-${a.id}`,
        kind: 'kyb' as const,
        queue: 'Seller KYB',
        title: a.businessName || a.ownerName || 'New seller',
        sub: last?.[1] ?? 'Business verification',
        due_at: (reviewDueAt('kyb', last?.[0] ?? a.createdAt) ?? new Date()).toISOString(),
        route: `/sellers/applications?application=${a.id}`,
      };
    }),
    ...disputes.map(d => ({
      id: `dispute-${d.id}`,
      kind: 'dispute' as const,
      queue: 'Disputes',
      title: d.description.length > 48 ? `${d.description.slice(0, 47)}…` : d.description,
      sub: `Case D-${d.caseNumber} · ${d.order?.orderNumber ?? 'Order'}${d.order?.auction?.gadget?.title ? ` · ${d.order.auction.gadget.title}` : ''}`,
      due_at: dueFrom(d.createdAt, REVIEW_TARGET_HOURS.dispute),
      route: `/disputes?case=${d.id}`,
    })),
    ...gadgets.map(g => ({
      id: `listing-${g.id}`,
      kind: 'listing' as const,
      queue: 'Listing review',
      title: g.title,
      sub: `New listing · ${g.seller?.businessName || g.seller?.fullName || g.brand}`,
      due_at: dueFrom(g.updatedAt ?? g.createdAt, REVIEW_TARGET_HOURS.listing),
      route: `/gadgets?status=pending&gadget=${g.id}`,
    })),
    ...hubOrders.map(o => ({
      id: `hub-${o.id}`,
      kind: 'hub' as const,
      queue: 'Inspection hub',
      title: o.auction?.gadget?.title ?? 'Device at hub',
      sub: `Order ${o.orderNumber} · ${hubStep(o.inspection)}`,
      // Waiting for its check (or a second check): from check-in or the ask. Already checked: from check-in.
      due_at: dueFrom(
        hubCheckWaitingSince({ ...o, checkedInAt: o.events[0]?.createdAt ?? null }) ?? o.events[0]?.createdAt ?? o.updatedAt,
        REVIEW_TARGET_HOURS.hub
      ),
      route: `/backoffice?order=${o.id}`,
    })),
    ...overdueDropoffs.map(({ o, due }) => ({
      id: `dropoff-${o.id}`,
      kind: 'hub' as const,
      queue: 'Inspection hub',
      title: o.auction?.gadget?.title ?? 'Paid order',
      sub: `Order ${o.orderNumber} · drop-off overdue · seller ${o.sellerId ? sellerCode(o.sellerId) : 'unknown'}`,
      due_at: due.toISOString(),
      route: `/orders?search=${encodeURIComponent(o.orderNumber)}`,
    })),
  ];

  if (payouts._count > 0) {
    items.push({
      id: 'payouts-ready',
      kind: 'payouts',
      queue: 'Payouts',
      title: `${payouts._count} payout${payouts._count === 1 ? '' : 's'} to send`,
      sub: `${money(toNumber(payouts._sum.amount))} to sellers' banks`,
      due_at: startOfLagosDay(1).toISOString(),
      route: '/payouts',
    });
  }

  items.sort((a, b) => (a.due_at ?? '').localeCompare(b.due_at ?? ''));
  return {
    total: items.length,
    items: items.slice(0, limit),
    /** Hours each queue should take (the "Due" column counts from these). */
    targets: REVIEW_TARGET_HOURS,
  };
};

type SeriesRow = { day: string; value: number };

const dailySeries = async (run: Run) => {
  const since = startOfLagosDay(-(SERIES_DAYS - 1));
  // Stored timestamps are UTC without a zone; turn them into Lagos calendar days.
  const [gmv, bids, users] = await Promise.all([
    run(() => prisma.$queryRaw<SeriesRow[]>`
      SELECT to_char((e.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(o.total_amount), 0)::float8 AS value
        FROM order_events e JOIN orders o ON o.id = e.order_id
       WHERE e.kind = 'payment' AND e.status = 'paid' AND e.created_at >= ${since}
       GROUP BY 1`),
    run(() => prisma.$queryRaw<SeriesRow[]>`
      SELECT to_char((b.bid_time AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day,
             COUNT(*)::float8 AS value
        FROM bids b WHERE b.bid_time >= ${since}
       GROUP BY 1`),
    run(() => prisma.$queryRaw<SeriesRow[]>`
      SELECT to_char((u.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day,
             COUNT(*)::float8 AS value
        FROM users u WHERE u.created_at >= ${since}
       GROUP BY 1`),
  ]);
  const map = (rows: SeriesRow[]) => new Map(rows.map(r => [r.day, Number(r.value)]));
  const [g, b, u] = [map(gmv), map(bids), map(users)];
  return Array.from({ length: SERIES_DAYS }, (_, i) => {
    const day = new Date(since.getTime() + i * DAY + 12 * HOUR).toLocaleDateString('en-CA', { timeZone: TZ });
    return { date: day, gmv: g.get(day) ?? 0, bids: b.get(day) ?? 0, users: u.get(day) ?? 0 };
  });
};

export const getOverview = async (adminId?: string) => {
  const now = new Date();
  const since30 = new Date(now.getTime() - SERIES_DAYS * DAY);
  // One limiter for the whole page: its 14 queries share LOAD_PARALLEL connections.
  const run = limiter(LOAD_PARALLEL);
  const [queues, paid30, endingSoon, bidsToday, escrow, series, attention, reviewTargets] = await Promise.all([
    run(() => getQueueCounts(adminId, now)),
    run(() => prisma.order.aggregate({
      where: { events: { some: { kind: 'payment', status: 'paid', createdAt: { gte: since30 } } } },
      _sum: { totalAmount: true },
      _count: true,
    })),
    run(() => prisma.auction.count({ where: { status: 'active', endTime: { gt: now, lte: new Date(now.getTime() + HOUR) } } })),
    run(() => prisma.bid.count({ where: { bidTime: { gte: startOfLagosDay() } } })),
    // In escrow: paid, not refunded, and the seller hasn't been released yet.
    run(() => prisma.order.aggregate({
      where: { paymentStatus: 'paid', payoutStatus: { in: ['pending', 'held'] } },
      _sum: { totalAmount: true },
      _count: true,
    })),
    dailySeries(run),
    getAttention(5, run),
    run(() => getReviewTargets(now)),
  ]);

  return {
    generated_at: now.toISOString(),
    stats: {
      gross_sales_30d: toNumber(paid30._sum.totalAmount),
      paid_orders_30d: paid30._count,
      live_auctions: queues.live_auctions,
      ending_next_hour: endingSoon,
      bids_today: bidsToday,
      held_in_escrow: toNumber(escrow._sum.totalAmount),
      escrow_orders: escrow._count,
      kyb_queue: queues.kyb,
      at_hub: queues.inspection_hub,
    },
    queues,
    series,
    attention,
    /** Seller checks, listings, hub check and cases against their review targets. */
    review_targets: reviewTargets,
  };
};

/** The rules the apps run on, read from the same constants the backend uses. */
export const getRules = () => ({
  fees: [
    {
      key: 'platform_fee',
      label: 'Platform fee',
      value: 'By price band (seller agreement)',
      note: 'Taken from the seller payout. Orders keep the fee they sold with.',
      tiers: PLATFORM_FEE_TIERS.map(t => t.label),
    },
    { key: 'delivery_fee', label: 'Delivery fee', value: money(config.deliveryFee), note: 'Added to the buyer total' },
    { key: 'bid_hold', label: 'Bid commitment', value: money(BID_COMMITMENT_AMOUNT), note: 'Held in the wallet for each auction bid on, until it ends' },
    { key: 'min_increment', label: 'Smallest bid step', value: money(config.minBidIncrement), note: 'Bigger steps apply on pricier items' },
  ],
  rules: [
    { key: 'pay_window', label: 'Time to pay after winning', value: `${ORDER_PAYMENT_EXPIRY_HOURS} hours` },
    { key: 'second_chance', label: 'Second-chance offer', value: `${OFFER_WINDOW_HOURS} hours to accept` },
    { key: 'dropoff', label: 'Seller drops it at the hub', value: DROPOFF_RULE, note: 'Computer Village hub, open Monday to Saturday' },
    { key: 'missed_payments', label: 'Missed payments', value: `${MISSED_PAYMENT_LIMIT} in ${MISSED_PAYMENT_LOOKBACK_DAYS} days pauses bidding for ${BIDDING_PAUSE_DAYS} days` },
    { key: 'confirm_window', label: 'Buyer confirms delivery', value: `${CONFIRM_WINDOW_HOURS} hours, then we confirm for them` },
    { key: 'return_window', label: 'Return after a refund decision', value: `${RETURN_WINDOW_DAYS} days` },
    { key: 'auto_extend', label: 'Late bids extend the auction', value: `${config.autoExtendMinutes} minutes` },
    { key: 'auction_length', label: 'Default auction length', value: `${config.defaultAuctionDurationHours} hours` },
  ],
  // The queues show what's overdue against these (Overview, Seller KYB, Listing review, Inspection hub, Disputes).
  review_targets: REVIEW_QUEUES.map(q => ({
    key: q,
    label: REVIEW_QUEUE_INFO[q].label,
    value: targetLabel(q),
    note: `Counted from when ${REVIEW_QUEUE_INFO[q].event}`,
  })),
});

/** Launch readiness, from real settings and data. Never returns a secret, only yes/no. */
export const getLaunchChecklist = async () => {
  const [verifiedSellers, auctions, admins, paidOrders] = await Promise.all([
    prisma.user.count({ where: { role: 'seller', sellerKybStatus: 'approved' } }),
    prisma.auction.count(),
    prisma.user.count({ where: { role: 'admin', isActive: true } }),
    prisma.order.count({ where: { paymentStatus: { in: ['paid', 'refunded'] } } }),
  ]);
  const env = process.env;
  const items = [
    { key: 'paystack_live', label: 'Paystack live keys', done: !!env.PAYSTACK_SECRET_KEY?.startsWith('sk_live_'), hint: 'Payments still use test keys.' },
    { key: 'email', label: 'Email sending', done: !!env.RESEND_API_KEY && !!env.EMAIL_FROM, hint: 'Add the Resend key and sender address.' },
    { key: 'sms', label: 'SMS sender ID', done: !!env.TERMII_API_KEY && !!env.TERMII_SENDER_ID, hint: 'Termii key or sender ID is missing.' },
    { key: 'push', label: 'Push notifications', done: env.PUSH_NOTIFICATIONS_DISABLED !== 'true' && !!env.EXPO_ACCESS_TOKEN, hint: 'Add the Expo access token.' },
    { key: 'team', label: 'Second admin on the team', done: admins >= 2, hint: 'Invite someone so you are not the only admin.' },
    { key: 'seller', label: 'First seller verified', done: verifiedSellers > 0, hint: 'Approve a seller in the KYB queue.' },
    { key: 'auction', label: 'First auction listed', done: auctions > 0, hint: 'No auctions yet.' },
    { key: 'order', label: 'First paid order', done: paidOrders > 0, hint: 'No order has been paid yet.' },
  ];
  return { done: items.filter(i => i.done).length, total: items.length, items };
};

/* ---------- Sign-in page panel (public, before anyone signs in) ---------- */

type PanelItem = { title: string; sub: string; at: number };
export type SignInPanel = {
  ticker: { title: string; sub: string }[];
  escrow: { held: number; bars: number[] };
};

const ago = (d: Date, now = Date.now()) => {
  const m = Math.max(0, Math.round((now - d.getTime()) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.round(h / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
};

let panelCache: { at: number; data: SignInPanel } | null = null;

/**
 * The brand panel on the admin sign-in page. Anyone can load it, so it only carries what is
 * already public (live bids, seller codes, gadget titles, no staff names or payout amounts),
 * the escrow total, and the shape of the last 7 days of money coming in (relative bar
 * heights, not daily amounts). Cached for a minute.
 */
export const getSignInPanel = async (): Promise<SignInPanel> => {
  if (panelCache && Date.now() - panelCache.at < 60_000) return panelCache.data;
  const since7 = startOfLagosDay(-6);
  const [recentBids, seller, inspected, payout, escrow, days] = await Promise.all([
    prisma.bid.findMany({
      where: { auction: { status: 'active' } },
      orderBy: { bidTime: 'desc' },
      take: 1,
      select: {
        auctionId: true,
        bidTime: true,
        auction: { select: { currentPrice: true, totalBids: true, gadget: { select: { title: true } } } },
      },
    }),
    prisma.user.findFirst({
      where: { sellerKybStatus: 'approved', sellerKybReviewedAt: { not: null } },
      orderBy: { sellerKybReviewedAt: 'desc' },
      select: { id: true, sellerKybReviewedAt: true },
    }),
    // Every order is checked at the hub before it ships or is collected.
    prisma.orderEvent.findFirst({
      where: { kind: 'fulfillment', status: { in: ['shipped', 'delivered'] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, order: { select: { auction: { select: { gadget: { select: { title: true } } } } } } },
    }),
    prisma.order.findFirst({
      where: { payoutStatus: 'paid', payoutPaidAt: { not: null }, sellerId: { not: null } },
      orderBy: { payoutPaidAt: 'desc' },
      select: { sellerId: true, payoutPaidAt: true },
    }),
    prisma.order.aggregate({
      where: { paymentStatus: 'paid', payoutStatus: { in: ['pending', 'held'] } },
      _sum: { totalAmount: true },
    }),
    prisma.$queryRaw<SeriesRow[]>`
      SELECT to_char((e.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(o.total_amount), 0)::float8 AS value
        FROM order_events e JOIN orders o ON o.id = e.order_id
       WHERE e.kind = 'payment' AND e.status = 'paid' AND e.created_at >= ${since7}
       GROUP BY 1`,
  ]);

  // Always in this order: a new bid, a seller approved, an inspection passed, a payout sent.
  const items: PanelItem[] = [];
  const bid = recentBids.find(b => b.auction);
  if (bid?.auction) {
    const n = bid.auction.totalBids ?? 0;
    items.push({
      title: `New bid on ${bid.auction.gadget?.title ?? 'a gadget'}`,
      sub: `${money(toNumber(bid.auction.currentPrice))} · ${n} bid${n === 1 ? '' : 's'}`,
      at: bid.bidTime?.getTime() ?? 0,
    });
  }
  if (seller?.sellerKybReviewedAt) {
    items.push({ title: `Seller approved · ${sellerCode(seller.id)}`, sub: `KYB checked ${ago(seller.sellerKybReviewedAt)}`, at: seller.sellerKybReviewedAt.getTime() });
  }
  if (inspected) {
    const title = inspected.order?.auction?.gadget?.title;
    items.push({ title: 'Passed inspection', sub: title ? `${title} · at the hub` : `Checked at the hub ${ago(inspected.createdAt)}`, at: inspected.createdAt.getTime() });
  }
  if (payout?.payoutPaidAt && payout.sellerId) {
    items.push({ title: `Payout sent · ${sellerCode(payout.sellerId)}`, sub: `Released ${ago(payout.payoutPaidAt)}`, at: payout.payoutPaidAt.getTime() });
  }

  const byDay = new Map(days.map(r => [r.day, Number(r.value)]));
  const values = Array.from({ length: 7 }, (_, i) =>
    byDay.get(new Date(since7.getTime() + i * DAY + 12 * HOUR).toLocaleDateString('en-CA', { timeZone: TZ })) ?? 0
  );
  const max = Math.max(...values);

  const data: SignInPanel = {
    ticker: items.slice(0, 4).map(({ title, sub }) => ({ title, sub })),
    escrow: {
      held: toNumber(escrow._sum.totalAmount),
      bars: values.map(v => (max > 0 ? Math.round((v / max) * 100) / 100 : 0)),
    },
  };
  panelCache = { at: Date.now(), data };
  return data;
};
