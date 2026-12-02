import prisma from '../../config/prisma';
import config from '../../config';
import { Prisma } from '../../generated/prisma';
import { sellerCode } from '../buyer/sellerSummary.service';
import { USSD_BANKS } from '../payment/paystack.service';
import { sellerPayoutsLive } from '../wallet/wallet.service';
import { CONFIRM_WINDOW_HOURS, ORDER_PAYMENT_EXPIRY_HOURS } from '../order/order.service';
import { blockedOf, emailStatement, PayoutError } from '../seller/payouts.service';
import { namesMatch } from '../seller/payoutAccount.service';
import {
  PAYOUT_HOLD_DAYS,
  PAYOUT_HOUR,
  lastPayoutTime,
  lagosShortDate,
  nextPayoutTime,
  pausedForSlot,
} from '../seller/payoutSchedule';
import { Page, Paged, slicePage } from './paging';
import { ordersWithOpenChargeback } from '../payment/paystackDisputes.service';
import {
  BatchFact,
  LedgerEntry,
  LedgerFilter,
  OrderFact,
  PayMethod,
  composeLedger,
  daySide,
  filterLedger,
  lagosDay,
  lagosWeekStart,
  lastDays,
  ledgerCounts,
  ledgerCsv,
  ledgerStats,
  maskKey,
  payMethodOf,
  paystackModeOf,
  previewAfterCharges,
  refundCode,
  round2,
} from './escrowLedger';

/**
 * Admin › Payouts & escrow: read-only views over money we already record (orders, 6 pm payouts,
 * refunds, Paystack payments). Nothing here moves money. The only actions on these pages are the
 * existing ones: Mark paid / Mark failed (adminPayouts.routes), Hold / Release (PATCH /admin/orders),
 * and the seller's payout statement email (the same one the seller can ask for).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const num = (v: unknown): number => (v == null ? 0 : Number(v.toString()));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export class MoneyError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const caseLabel = (n: number) => `D-${n}`;

/* ---------------- Sellers: who can be paid at the next run ---------------- */

const sellerSelect = {
  id: true,
  fullName: true,
  businessName: true,
  email: true,
  isActive: true,
  twoFactorEnabled: true,
  payoutBankCode: true,
  payoutBankName: true,
  payoutAccountNumber: true,
  payoutAccountName: true,
  payoutsPausedUntil: true,
  sellerApplication: { select: { status: true, businessName: true } },
  restrictions: { where: { kind: 'pause_listings', status: 'active' }, select: { id: true } },
} satisfies Prisma.UserSelect;

type SellerInfo = Prisma.UserGetPayload<{ select: typeof sellerSelect }>;

const businessOf = (s: Pick<SellerInfo, 'businessName' | 'sellerApplication'>) =>
  (s.sellerApplication?.status === 'approved' ? s.sellerApplication.businessName?.trim() : null) ||
  s.businessName?.trim() ||
  s.sellerApplication?.businessName?.trim() ||
  null;

const sellerName = (s: Pick<SellerInfo, 'businessName' | 'sellerApplication' | 'fullName'>) => businessOf(s) || s.fullName;

const sellerRef = (s: SellerInfo | { id: string; fullName: string; businessName: string | null }) => ({
  id: s.id,
  code: sellerCode(s.id),
  name: 'sellerApplication' in s ? sellerName(s) : s.businessName?.trim() || s.fullName,
});

/** When the payout account changed (the pause runs PAYOUT_HOLD_DAYS from then). */
const accountChangedAt = (pausedUntil: Date) => new Date(pausedUntil.getTime() - PAYOUT_HOLD_DAYS * DAY);

type Check = { ok: boolean; label: string; code: string };

/** Why this seller would be left out of the run at `slot` (same order of checks as the run), or Ready. */
const checkFor = (s: SellerInfo, slot: Date): Check => {
  if (s.isActive === false) return { ok: false, code: 'inactive', label: 'Seller account is off' };
  if (s.restrictions.length) return { ok: false, code: 'held', label: 'Listings paused by our team' };
  const block = blockedOf({ ...s, payoutsPausedUntil: null });
  if (block?.code === 'PAYOUT_ACCOUNT_REQUIRED') return { ok: false, code: 'no_account', label: 'No payout account' };
  if (block?.code === 'TWO_STEP_REQUIRED') return { ok: false, code: 'no_two_step', label: '2-step sign-in off' };
  if (pausedForSlot(s.payoutsPausedUntil, slot)) {
    return {
      ok: false,
      code: 'paused',
      label: `Bank changed ${lagosShortDate(accountChangedAt(s.payoutsPausedUntil!))} · pays from ${lagosShortDate(s.payoutsPausedUntil!)}`,
    };
  }
  return { ok: true, code: 'ready', label: 'Ready' };
};

const loadSellers = async (ids: string[]) => {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, SellerInfo>();
  const rows = await prisma.user.findMany({ where: { id: { in: unique } }, select: sellerSelect });
  return new Map(rows.map(r => [r.id, r]));
};

/* ---------------- Payouts tab: rows ---------------- */

export type PayoutTab = 'due' | 'held' | 'paid' | 'failed' | 'refunds';

export type PayoutRow = {
  key: string;
  kind: 'order' | 'payout';
  order_id: string | null;
  order_number: string | null;
  title: string | null;
  more_orders: number;
  payout_id: string | null;
  reference: string | null;
  seller: { id: string; code: string; name: string } | null;
  sale: number | null;
  platform_fee: number | null;
  payout: number;
  status: 'due' | 'held' | 'paid' | 'failed' | 'refunded';
  why: string;
  /** A 6 pm payout our team sends by hand: Pay now = send it, then Mark paid. */
  can_pay_now: boolean;
  /** Ready for the next run: can be held back. */
  can_hold: boolean;
  /** Held by our team, nothing else keeping it: can be released. */
  can_release: boolean;
  /** Paystack is sending it (payouts live). */
  with_paystack: boolean;
  account: { bank: string | null; last4: string | null; name: string | null } | null;
  at: string | null;
};

const orderSelect = {
  id: true,
  orderNumber: true,
  totalAmount: true,
  deliveryFee: true,
  platformFee: true,
  sellerPayout: true,
  payoutStatus: true,
  payoutBatchId: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  buyerConfirmedAt: true,
  createdAt: true,
  sellerId: true,
  auction: { select: { gadget: { select: { title: true } } } },
  disputes: { select: { id: true, caseNumber: true, status: true, outcome: true }, orderBy: { createdAt: 'desc' as const } },
  events: {
    where: { OR: [{ kind: 'fulfillment', status: 'delivered' }, { kind: 'payment', status: 'refunded' }] },
    select: { kind: true, status: true, createdAt: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.OrderSelect;

type OrderRowData = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const saleOf = (o: { totalAmount: unknown; deliveryFee: unknown }) => round2(num(o.totalAmount) - num(o.deliveryFee));
const eventAt = (o: OrderRowData, kind: string, status: string) => o.events.find(e => e.kind === kind && e.status === status)?.createdAt ?? null;
const openCase = (o: OrderRowData) => o.disputes.find(d => d.status === 'open' || d.status === 'investigating');
const refundCase = (o: OrderRowData) => o.disputes.find(d => d.outcome === 'refund');

const dayWord = (d: Date, now: Date) => {
  const day = lagosDay(d);
  if (day === lagosDay(now)) return 'today';
  if (day === lagosDay(new Date(now.getTime() - DAY))) return 'yesterday';
  return `on ${lagosShortDate(d)}`;
};

/** Why a ready order is due: the buyer confirmed, or we did 48 hours after delivery. */
const confirmWhy = (o: OrderRowData, now: Date) => {
  const delivered = eventAt(o, 'fulfillment', 'delivered');
  const confirmed = o.buyerConfirmedAt;
  if (!confirmed) return 'Ready for the next 6 pm run';
  // Our job confirms CONFIRM_WINDOW_HOURS after delivery; the buyer can only confirm before that.
  if (delivered && confirmed.getTime() - delivered.getTime() >= CONFIRM_WINDOW_HOURS * HOUR - 60_000) {
    return `Auto-release · ${CONFIRM_WINDOW_HOURS}h passed`;
  }
  return `Buyer confirmed ${dayWord(confirmed, now)}`;
};

const orderRow = (o: OrderRowData, seller: SellerInfo | undefined, status: PayoutRow['status'], why: string): PayoutRow => ({
  key: `o:${o.id}`,
  kind: 'order',
  order_id: o.id,
  order_number: o.orderNumber,
  title: o.auction?.gadget?.title ?? null,
  more_orders: 0,
  payout_id: null,
  reference: null,
  seller: seller ? sellerRef(seller) : null,
  sale: saleOf(o),
  platform_fee: round2(num(o.platformFee)),
  payout: round2(num(o.sellerPayout)),
  status,
  why,
  can_pay_now: false,
  can_hold: false,
  can_release: false,
  with_paystack: false,
  account: null,
  at: iso(o.buyerConfirmedAt ?? o.createdAt),
});

const batchInclude = {
  seller: { select: sellerSelect },
  markedBy: { select: { id: true, fullName: true } },
  orders: {
    select: {
      id: true,
      orderNumber: true,
      totalAmount: true,
      deliveryFee: true,
      platformFee: true,
      sellerPayout: true,
      auction: { select: { gadget: { select: { title: true } } } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
} satisfies Prisma.SellerPayoutInclude;

type BatchData = Prisma.SellerPayoutGetPayload<{ include: typeof batchInclude }>;

const QUEUED = 'queued';
const STARTING = 'starting';
const withPaystack = (b: { transferCode: string | null; markedById: string | null }) => b.transferCode !== null && !b.markedById;

/** "Nov 24, 6:00 pm run" */
const runWords = (slot: Date) => {
  const time = slot.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Lagos' }).toLowerCase();
  return `${lagosShortDate(slot)}, ${time} run`;
};

const batchRow = (b: BatchData, now: Date): PayoutRow => {
  const first = b.orders[0];
  const paystack = withPaystack(b);
  const status = b.status as 'sending' | 'paid' | 'failed';
  const why =
    status === 'paid'
      ? `Paid ${b.paidAt ? dayWord(b.paidAt, now) : ''}${b.markedBy ? ` · marked by ${b.markedBy.fullName}` : paystack ? ' · Paystack' : ''}`.trim()
      : status === 'failed'
        ? b.failureReason || "The bank didn't accept it"
        : paystack
          ? 'Paystack is sending it'
          : `${runWords(b.scheduledFor)} · send by hand, then mark it paid`;
  return {
    key: `p:${b.id}`,
    kind: 'payout',
    order_id: first?.id ?? null,
    order_number: first?.orderNumber ?? null,
    title: first?.auction?.gadget?.title ?? (b.orders.length ? null : `${b.orderCount} order${b.orderCount === 1 ? '' : 's'}`),
    more_orders: Math.max(0, b.orders.length - 1),
    payout_id: b.id,
    reference: b.reference,
    seller: sellerRef(b.seller),
    sale: b.orders.length ? round2(b.orders.reduce((s, o) => s + saleOf(o), 0)) : null,
    platform_fee: b.orders.length ? round2(b.orders.reduce((s, o) => s + num(o.platformFee), 0)) : null,
    payout: round2(num(b.amount)),
    status: status === 'sending' ? 'due' : status,
    why,
    can_pay_now: status === 'sending' && (b.transferCode === null || b.transferCode === QUEUED),
    can_hold: false,
    can_release: false,
    with_paystack: status === 'sending' && paystack && b.transferCode !== QUEUED,
    account: { bank: b.bankName, last4: b.accountLast4, name: b.accountName },
    at: iso(status === 'paid' ? b.paidAt : b.scheduledFor),
  };
};

/** Orders waiting for a payout (ready, not in one yet) and held ones, split into Due and Held. */
const dueAndHeld = async (now = new Date()) => {
  const [orders, sending] = await Promise.all([
    prisma.order.findMany({
      where: {
        paymentStatus: 'paid',
        OR: [{ payoutStatus: 'ready', payoutBatchId: null }, { payoutStatus: 'held' }],
      },
      select: orderSelect,
      orderBy: { createdAt: 'asc' },
    }),
    prisma.sellerPayout.findMany({
      where: { status: 'sending' },
      include: batchInclude,
      orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }],
    }),
  ]);
  const [sellers, chargebacks] = await Promise.all([
    loadSellers(orders.map(o => o.sellerId ?? '')),
    ordersWithOpenChargeback(orders.filter(o => o.payoutStatus === 'held').map(o => o.id)),
  ]);
  const slot = nextPayoutTime(now);
  const due: PayoutRow[] = sending.map(b => batchRow(b, now));
  const held: PayoutRow[] = [];

  for (const o of orders) {
    const seller = o.sellerId ? sellers.get(o.sellerId) : undefined;
    const open = openCase(o);
    const refund = refundCase(o);
    if (o.payoutStatus === 'held') {
      const chargeback = chargebacks.has(o.id);
      const why = open
        ? `Case ${caseLabel(open.caseNumber)} open`
        : refund
          ? `Refund decided · case ${caseLabel(refund.caseNumber)}`
          : chargeback
            ? 'Chargeback open at the bank'
            : 'Held by our team';
      held.push({ ...orderRow(o, seller, 'held', why), can_release: !open && !refund && !chargeback });
      continue;
    }
    // Ready: the run takes it unless something below keeps it out.
    const why = open
      ? `Case ${caseLabel(open.caseNumber)} open`
      : refund
        ? `Refund decided · case ${caseLabel(refund.caseNumber)}`
        : o.fulfillmentStatus !== 'delivered'
          ? 'Not delivered yet'
          : !seller
            ? 'No seller on this order'
            : (() => {
                const c = checkFor(seller, slot);
                return c.ok ? null : c.label;
              })();
    if (why) held.push(orderRow(o, seller, 'held', why));
    else due.push({ ...orderRow(o, seller, 'due', confirmWhy(o, now)), can_hold: true });
  }
  return { due, held };
};

const matchRow = (r: PayoutRow, q: string) =>
  [r.order_number, r.title, r.reference, r.seller?.name, r.seller?.code].some(v => v?.toLowerCase().includes(q));

/** Paid or failed 6 pm payouts, newest first. */
const batchesPage = async (status: 'paid' | 'failed', search: string | undefined, p: Page, now: Date): Promise<Paged<PayoutRow>> => {
  const q = search?.trim();
  const where: Prisma.SellerPayoutWhereInput = {
    status,
    ...(q
      ? {
          OR: [
            { reference: { contains: q, mode: 'insensitive' } },
            { accountName: { contains: q, mode: 'insensitive' } },
            { seller: { businessName: { contains: q, mode: 'insensitive' } } },
            { seller: { fullName: { contains: q, mode: 'insensitive' } } },
            { orders: { some: { orderNumber: { contains: q, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.sellerPayout.findMany({
      where,
      include: batchInclude,
      orderBy: status === 'paid' ? [{ paidAt: 'desc' }, { createdAt: 'desc' }] : [{ updatedAt: 'desc' }],
      skip: p.skip,
      take: p.limit,
    }),
    prisma.sellerPayout.count({ where }),
  ]);
  return { items: rows.map(b => batchRow(b, now)), total };
};

/** Orders the buyer was refunded for: the seller's payout for them was stopped. */
const refundedOrders = async () => {
  const rows = await prisma.order.findMany({ where: { paymentStatus: 'refunded', sellerId: { not: null } }, select: orderSelect });
  const sellers = await loadSellers(rows.map(o => o.sellerId ?? ''));
  return rows
    .map(o => {
      const at = eventAt(o, 'payment', 'refunded');
      const refund = refundCase(o);
      const why = `Buyer refunded${at ? ` ${dayWord(at, new Date())}` : ''} · ${refund ? `case ${caseLabel(refund.caseNumber)}` : o.fulfillmentStatus === 'cancelled' ? 'order cancelled' : 'payout stopped'}`;
      return { row: { ...orderRow(o, o.sellerId ? sellers.get(o.sellerId) : undefined, 'refunded', why), at: iso(at) }, at };
    })
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .map(r => r.row);
};

export const listPayoutRows = async (tab: PayoutTab, search: string | undefined, p: Page, now = new Date()): Promise<Paged<PayoutRow>> => {
  if (tab === 'paid' || tab === 'failed') return batchesPage(tab, search, p, now);
  const q = search?.trim().toLowerCase();
  const rows = tab === 'refunds' ? await refundedOrders() : (await dueAndHeld(now))[tab];
  return slicePage(q ? rows.filter(r => matchRow(r, q)) : rows, p);
};

/* ---------------- Payouts tab: stat cards and counts ---------------- */

export const payoutsSummary = async (now = new Date()) => {
  const week = lagosWeekStart(now);
  const [escrow, { due, held }, paidWeek, counts, refunded] = await Promise.all([
    // Same rule as Overview › Held in escrow: paid, and the seller hasn't been released yet.
    prisma.order.aggregate({
      where: { paymentStatus: 'paid', payoutStatus: { in: ['pending', 'held'] } },
      _sum: { totalAmount: true },
      _count: true,
    }),
    dueAndHeld(now),
    prisma.sellerPayout.aggregate({ where: { status: 'paid', paidAt: { gte: week } }, _sum: { amount: true }, _count: true }),
    prisma.sellerPayout.groupBy({ by: ['status'], _count: true }),
    prisma.orderEvent.findMany({
      where: { kind: 'payment', status: 'refunded', createdAt: { gte: week }, order: { paymentStatus: 'refunded' } },
      select: { orderId: true, order: { select: { totalAmount: true } } },
    }),
  ]);
  const count = (s: string) => counts.find(c => c.status === s)?._count ?? 0;
  const refundedOrdersThisWeek = new Map(refunded.map(r => [r.orderId, num(r.order.totalAmount)]));
  const refundsTotal = await prisma.order.count({ where: { paymentStatus: 'refunded', sellerId: { not: null } } });
  const next = nextPayoutTime(now);
  const secret = config.paystack.secretKey;
  return {
    stats: {
      held_in_escrow: { amount: round2(num(escrow._sum.totalAmount)), orders: escrow._count },
      due_to_sellers: {
        amount: round2(due.reduce((s, r) => s + r.payout, 0)),
        payouts: due.filter(r => r.kind === 'payout').length,
        orders: due.filter(r => r.kind === 'order').length,
      },
      paid_this_week: { amount: round2(num(paidWeek._sum.amount)), payouts: paidWeek._count },
      refunded_this_week: {
        amount: round2([...refundedOrdersThisWeek.values()].reduce((s, v) => s + v, 0)),
        orders: refundedOrdersThisWeek.size,
      },
    },
    counts: { due: due.length, held: held.length, paid: count('paid'), failed: count('failed'), refunds: refundsTotal },
    automatic: sellerPayoutsLive(),
    next_run_at: next.toISOString(),
    run_hour: PAYOUT_HOUR,
    paystack: { mode: paystackModeOf(secret), configured: !!secret },
  };
};

/* ---------------- One payout ---------------- */

type TimelineStep = { label: string; sub: string | null; at: string | null; state: 'done' | 'current' | 'upcoming' | 'failed' };

export const getPayout = async (id: string, now = new Date()) => {
  if (!UUID.test(id)) throw new MoneyError('Payout not found', 404);
  const b = await prisma.sellerPayout.findUnique({
    where: { id },
    include: {
      ...batchInclude,
      charges: {
        where: { status: 'applied' },
        select: { id: true, amount: true, reason: true, order: { select: { orderNumber: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!b) throw new MoneyError('Payout not found', 404);
  const audit = await prisma.auditLog.findMany({
    where: { resourceType: 'seller_payout', resourceId: id },
    select: { action: true, createdAt: true, changes: true, user: { select: { fullName: true } } },
    orderBy: { createdAt: 'asc' },
  });

  // A failed payout's orders went back to ready; when our team marked it failed, the audit log kept which.
  let orders = b.orders;
  let ordersFromAudit = false;
  if (!orders.length) {
    const failedAudit = audit.find(a => a.action === 'seller_payout_marked_failed');
    const numbers = ((failedAudit?.changes as { orders?: unknown } | null)?.orders ?? []) as unknown[];
    const list = numbers.filter((n): n is string => typeof n === 'string').slice(0, 200);
    if (list.length) {
      orders = await prisma.order.findMany({
        where: { orderNumber: { in: list } },
        select: batchInclude.orders.select,
        orderBy: { createdAt: 'asc' },
      });
      ordersFromAudit = orders.length > 0;
    }
  }

  const status = b.status as 'sending' | 'paid' | 'failed';
  const paystack = withPaystack(b);
  const code = b.transferCode;
  const placeholder = code === QUEUED || code === STARTING;
  const business = businessOf(b.seller);
  const markedPaid = audit.find(a => a.action === 'seller_payout_marked_paid');
  const markedFailed = audit.find(a => a.action === 'seller_payout_marked_failed');
  const sales = round2(orders.reduce((s, o) => s + saleOf(o), 0));
  const fees = round2(orders.reduce((s, o) => s + num(o.platformFee), 0));

  const timeline: TimelineStep[] = [
    {
      label: 'Payout made',
      sub: `${runWords(b.scheduledFor)} · ${b.orderCount} order${b.orderCount === 1 ? '' : 's'}`,
      at: iso(b.createdAt),
      state: 'done',
    },
  ];
  if (paystack && !placeholder) timeline.push({ label: 'Sent to Paystack', sub: code, at: null, state: 'done' });
  if (status === 'sending') {
    if (paystack) {
      timeline.push({
        label: placeholder ? 'Starting the Paystack transfer' : 'Waiting for the bank',
        sub: 'It updates by itself when the bank answers',
        at: null,
        state: 'current',
      });
    } else {
      timeline.push({
        label: 'Waiting to be sent by hand',
        sub: 'Send it from our bank, then mark it paid with the bank reference',
        at: null,
        state: 'current',
      });
    }
    timeline.push({ label: "In the seller's account", sub: null, at: null, state: 'upcoming' });
  } else if (status === 'paid') {
    timeline.push(
      b.markedById
        ? {
            label: `Marked paid${b.markedBy ? ` by ${b.markedBy.fullName}` : ''}`,
            sub: !placeholder && code ? `Bank reference ${code}` : null,
            at: iso(markedPaid?.createdAt ?? b.paidAt),
            state: 'done',
          }
        : { label: 'Bank confirmed', sub: "Money is in the seller's account", at: iso(b.paidAt), state: 'done' }
    );
  } else {
    timeline.push({
      label: b.markedById ? `Marked failed${b.markedBy ? ` by ${b.markedBy.fullName}` : ''}` : 'Bank turned it down',
      sub: b.failureReason,
      at: iso(markedFailed?.createdAt ?? b.updatedAt),
      state: 'failed',
    });
    timeline.push({
      label: 'Orders back for the next 6 pm run',
      sub: 'They go out again by themselves once the seller can be paid',
      at: null,
      state: 'current',
    });
  }

  return {
    id: b.id,
    reference: b.reference,
    status,
    amount: round2(num(b.amount)),
    order_count: b.orderCount,
    scheduled_for: b.scheduledFor.toISOString(),
    run: runWords(b.scheduledFor),
    created_at: b.createdAt.toISOString(),
    paid_at: iso(b.paidAt),
    failure_reason: status === 'failed' ? b.failureReason : null,
    with_paystack: paystack,
    transfer_state: status !== 'sending' || code === null ? null : code === QUEUED ? 'queued' : code === STARTING ? 'starting' : 'sent',
    can_mark: status === 'sending' && (code === null || code === QUEUED),
    automatic: sellerPayoutsLive(),
    next_run_at: nextPayoutTime(now).toISOString(),
    seller: { ...sellerRef(b.seller), email: b.seller.email },
    totals: { sales, platform_fees: fees, charges: round2(num(b.chargesTotal)), paid_to_seller: round2(num(b.amount)) },
    orders: orders.map(o => ({
      id: o.id,
      order_number: o.orderNumber,
      title: o.auction?.gadget?.title ?? null,
      sale: saleOf(o),
      platform_fee: round2(num(o.platformFee)),
      to_seller: round2(num(o.sellerPayout)),
    })),
    orders_from_audit: ordersFromAudit,
    charges: b.charges.map(c => ({ id: c.id, reason: c.reason, amount: round2(num(c.amount)), order_number: c.order?.orderNumber ?? null })),
    transfer: {
      bank: b.bankName,
      account_name: b.accountName,
      account_last4: b.accountLast4,
      name_check: b.accountName && business ? (namesMatch(b.accountName, business) ? 'matches' : 'differs') : 'unknown',
      business_name: business,
      transfer_code: paystack && !placeholder ? code : null,
      bank_reference: b.markedById && !placeholder ? code : null,
      reference: b.reference,
      paystack_reference: paystack ? b.reference.toLowerCase() : null,
    },
    timeline,
  };
};

/** The payout statement email (the one the seller can ask for in the app), sent to their own email. */
export const emailPayoutStatement = async (id: string) => {
  if (!UUID.test(id)) throw new MoneyError('Payout not found', 404);
  const b = await prisma.sellerPayout.findUnique({ where: { id }, select: { sellerId: true, status: true, reference: true } });
  if (!b) throw new MoneyError('Payout not found', 404);
  try {
    const r = await emailStatement(b.sellerId, id);
    return { ...r, reference: b.reference };
  } catch (e) {
    if (!(e instanceof PayoutError)) throw e;
    if (e.code === 'EMAIL_REQUIRED') throw new MoneyError('This seller has no email address on their account.', 409);
    if (e.code === 'STATEMENT_JUST_SENT') throw new MoneyError('A statement for this payout just went out. Wait a minute before sending another.', 429);
    throw new MoneyError(e.message, e.status);
  }
};

/* ---------------- Payout runs ---------------- */

export const getRuns = async (now = new Date()) => {
  const next = nextPayoutTime(now);
  const ready = await prisma.order.findMany({
    where: {
      payoutStatus: 'ready',
      payoutBatchId: null,
      paymentStatus: 'paid',
      fulfillmentStatus: 'delivered',
      sellerId: { not: null },
      disputes: { none: { OR: [{ status: { in: ['open', 'investigating'] } }, { outcome: 'refund' }] } },
    },
    select: { id: true, orderNumber: true, sellerPayout: true, sellerId: true },
    orderBy: { createdAt: 'asc' },
  });
  const bySeller = new Map<string, typeof ready>();
  for (const o of ready) bySeller.set(o.sellerId!, [...(bySeller.get(o.sellerId!) ?? []), o]);
  const sellerIds = [...bySeller.keys()];
  const [sellers, charges] = await Promise.all([
    loadSellers(sellerIds),
    sellerIds.length
      ? prisma.sellerCharge.findMany({
          where: { sellerId: { in: sellerIds }, status: 'pending', payoutId: null },
          select: { sellerId: true, amount: true },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
  ]);

  const rows = sellerIds
    .map(id => {
      const s = sellers.get(id);
      const orders = bySeller.get(id)!;
      const gross = round2(orders.reduce((sum, o) => sum + num(o.sellerPayout), 0));
      const preview = previewAfterCharges(
        gross,
        charges.filter(c => c.sellerId === id).map(c => num(c.amount))
      );
      const check: Check = s ? checkFor(s, next) : { ok: false, code: 'missing', label: 'Seller not found' };
      return {
        seller: s ? sellerRef(s) : { id, code: sellerCode(id), name: 'Seller' },
        orders: orders.map(o => ({ id: o.id, order_number: o.orderNumber })),
        gross,
        amount: preview.amount,
        charges: preview.charges,
        bank: s?.payoutBankName ?? null,
        last4: s?.payoutAccountNumber ? s.payoutAccountNumber.slice(-4) : null,
        check,
      };
    })
    .sort((a, b) => Number(b.check.ok) - Number(a.check.ok) || b.amount - a.amount);
  const included = rows.filter(r => r.check.ok);

  // The last 20 runs, newest first.
  const slots = await prisma.sellerPayout.groupBy({
    by: ['scheduledFor'],
    orderBy: { scheduledFor: 'desc' },
    take: 20,
  });
  const runPayouts = slots.length
    ? await prisma.sellerPayout.findMany({
        where: { scheduledFor: { in: slots.map(s => s.scheduledFor) } },
        select: {
          scheduledFor: true,
          status: true,
          amount: true,
          transferCode: true,
          markedById: true,
          markedBy: { select: { fullName: true } },
        },
      })
    : [];
  const recent = slots.map(({ scheduledFor }) => {
    const list = runPayouts.filter(p => p.scheduledFor.getTime() === scheduledFor.getTime());
    const by = (s: string) => list.filter(p => p.status === s).length;
    const markers = [...new Set(list.map(p => p.markedBy?.fullName).filter((n): n is string => !!n))];
    const viaPaystack = list.some(withPaystack);
    return {
      slot: scheduledFor.toISOString(),
      payouts: list.length,
      total: round2(list.reduce((s, p) => s + num(p.amount), 0)),
      paid: by('paid'),
      failed: by('failed'),
      sending: by('sending'),
      sent_by: [...(viaPaystack ? ['Paystack'] : []), ...markers],
    };
  });

  return {
    next_run_at: next.toISOString(),
    last_run_at: lastPayoutTime(now).toISOString(),
    automatic: sellerPayoutsLive(),
    run_hour: PAYOUT_HOUR,
    every_day: true,
    preview: {
      sellers: rows.length,
      included: included.length,
      total: round2(included.reduce((s, r) => s + r.amount, 0)),
      charges: round2(included.reduce((s, r) => s + r.charges, 0)),
      left_out: rows.length - included.length,
      rows,
    },
    recent,
  };
};

/* ---------------- Escrow ledger ---------------- */

/**
 * payment_transactions.updated_at is stamped by a DB trigger with the session's local NOW() (Lagos
 * locally), unlike the UTC wall-clock times Prisma writes. Read it back as UTC wall-clock.
 */
const UTC_UPDATED_AT = Prisma.sql`timezone('UTC', updated_at::timestamptz)`;

type FactRow = {
  id: string;
  order_number: string;
  total_amount: unknown;
  platform_fee: unknown;
  delivery_fee: unknown;
  seller_payout: unknown;
  payment_status: string | null;
  payout_status: string | null;
  payout_batch_id: string | null;
  payout_paid_at: Date | null;
  payout_reference: string | null;
  created_at: Date | null;
  seller_name: string | null;
  paid_event: Date | null;
  refunded_event: Date | null;
  gateway_reference: string | null;
  channel: string | null;
  pt_at: Date | null;
  wallet_paid_at: Date | null;
  return_reference: string | null;
  return_destination: string | null;
  card_refund_ref: string | null;
  return_refunded_at: Date | null;
  wallet_refund_at: Date | null;
};

/** Every paid (or since refunded) order with what the ledger needs, plus the paid 6 pm payouts. */
const loadLedgerFacts = async () => {
  const rows = await prisma.$queryRaw<FactRow[]>`
    SELECT o.id, o.order_number, o.total_amount, o.platform_fee, o.delivery_fee, o.seller_payout,
      o.payment_status, o.payout_status, o.payout_batch_id, o.payout_paid_at, o.payout_reference, o.created_at,
      COALESCE(NULLIF(TRIM(u.business_name), ''), u.full_name) AS seller_name,
      ev.paid_event, ev.refunded_event,
      pt.gateway_reference, pt.channel, pt.updated_at AS pt_at,
      wp.created_at AS wallet_paid_at,
      dr.refund_reference AS return_reference, dr.refund_destination AS return_destination, dr.refunded_at AS return_refunded_at,
      wr.created_at AS wallet_refund_at
    FROM orders o
    LEFT JOIN users u ON u.id = o.seller_id
    LEFT JOIN (
      SELECT order_id,
        MIN(created_at) FILTER (WHERE kind = 'payment' AND status = 'paid') AS paid_event,
        MAX(created_at) FILTER (WHERE kind = 'payment' AND status = 'refunded') AS refunded_event
      FROM order_events GROUP BY order_id
    ) ev ON ev.order_id = o.id
    LEFT JOIN (
      SELECT DISTINCT ON (metadata->>'order_id') metadata->>'order_id' AS order_id, gateway_reference,
        metadata->'card_refund'->>'reference' AS card_refund_ref,
        COALESCE(gateway_response->>'channel', payment_method) AS channel, ${UTC_UPDATED_AT} AS updated_at
      FROM payment_transactions
      WHERE status = 'success' AND metadata->>'order_id' IS NOT NULL
      ORDER BY metadata->>'order_id', updated_at DESC
    ) pt ON pt.order_id = o.id::text
    LEFT JOIN wallet_transactions wp ON wp.reference = o.order_number || '-BUYER-PAYMENT' AND wp.transaction_type = 'purchase'
    LEFT JOIN (
      SELECT DISTINCT ON (d.order_id) d.order_id, r.refund_reference, r.refund_destination, r.refunded_at
      FROM disputes d JOIN dispute_returns r ON r.dispute_id = d.id
      WHERE r.status = 'refunded'
      ORDER BY d.order_id, r.refunded_at DESC
    ) dr ON dr.order_id = o.id
    LEFT JOIN wallet_transactions wr ON wr.reference = o.order_number AND wr.transaction_type = 'refund' AND wr.status = 'completed'
    WHERE o.payment_status IN ('paid', 'refunded')`;

  const orders: OrderFact[] = rows.map(r => {
    const refunded = r.payment_status === 'refunded';
    const method: PayMethod = r.gateway_reference ? payMethodOf(r.channel) : r.wallet_paid_at ? 'wallet' : 'other';
    const refundTo: OrderFact['refundTo'] = !refunded
      ? null
      : r.return_destination === 'card' || r.return_destination === 'wallet'
        ? r.return_destination
        : r.wallet_refund_at
          ? 'wallet'
          : r.gateway_reference
            ? 'card'
            : null;
    return {
      id: r.id,
      number: r.order_number,
      total: num(r.total_amount),
      fee: num(r.platform_fee),
      delivery: num(r.delivery_fee),
      sellerPayout: num(r.seller_payout),
      paidAt: r.paid_event ?? r.pt_at ?? r.wallet_paid_at ?? r.created_at,
      method,
      payReference: r.gateway_reference ?? (r.wallet_paid_at ? 'Wallet' : null),
      refundedAt: refunded ? (r.refunded_event ?? r.return_refunded_at ?? r.wallet_refund_at ?? r.created_at) : null,
      refundReference: refunded ? (r.return_reference ?? r.card_refund_ref ?? refundCode(r.order_number)) : null,
      refundTo,
      payoutStatus: r.payout_status,
      payoutBatchId: r.payout_batch_id,
      payoutPaidAt: r.payout_paid_at,
      payoutReference: r.payout_reference,
      sellerName: r.seller_name,
    };
  });

  const paid = await prisma.sellerPayout.findMany({
    where: { status: 'paid', paidAt: { not: null } },
    select: {
      id: true,
      reference: true,
      amount: true,
      chargesTotal: true,
      paidAt: true,
      seller: { select: { fullName: true, businessName: true } },
      orders: { select: { id: true, orderNumber: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  const batches: BatchFact[] = paid.map(b => ({
    id: b.id,
    reference: b.reference,
    amount: num(b.amount),
    charges: num(b.chargesTotal),
    paidAt: b.paidAt!,
    sellerName: b.seller.businessName?.trim() || b.seller.fullName,
    orders: b.orders.map(o => ({ id: o.id, number: o.orderNumber })),
  }));
  return { orders, batches };
};

const loadLedger = async () => {
  const facts = await loadLedgerFacts();
  return { ...facts, entries: composeLedger(facts.orders, facts.batches) };
};

export const getLedger = async (filter: LedgerFilter, search: string | undefined, p: Page, now = new Date()) => {
  const { orders, entries } = await loadLedger();
  const shown = filterLedger(entries, filter, search).reverse();
  return {
    ...slicePage(shown, p),
    counts: ledgerCounts(entries, search),
    stats: { ...ledgerStats(entries, orders, now), paystack_costs: null as number | null },
  };
};

export const exportLedger = async (filter: LedgerFilter, search: string | undefined, now = new Date()) => {
  const { entries } = await loadLedger();
  const shown = filterLedger(entries, filter, search).reverse();
  return {
    filename: `escrow-ledger-${lagosDay(now)}${filter === 'all' ? '' : `-${filter}`}.csv`,
    rows: shown.length,
    csv: ledgerCsv(shown),
  };
};

/* ---------------- Reconciliation ---------------- */

export const getReconciliation = async (day: string | undefined, now = new Date()) => {
  const days = lastDays(now, 7);
  const chosen = day && days.includes(day) ? day : days[days.length - 1];
  const { orders, entries } = await loadLedger();
  const methods = new Map(orders.map(o => [o.id, o.method]));
  return {
    connected: false,
    mode: paystackModeOf(config.paystack.secretKey),
    days,
    day: chosen,
    ours: daySide(entries, chosen, methods),
    needs: [
      "Read Paystack's settlements for each day (Paystack's settlement API) with the secret key",
      'Match each settled payment, refund and transfer to our ledger by its reference',
      'Decide who may close a day, and what happens to a payment that doesn’t match',
    ],
  };
};

/* ---------------- Refunds ---------------- */

export type RefundTab = 'waiting' | 'processing' | 'done' | 'failed';

export type RefundRow = {
  key: string;
  code: string;
  status: RefundTab;
  at: string | null;
  order: { id: string; number: string; title: string | null } | null;
  buyer: { id: string; name: string } | null;
  reason: string;
  amount: number;
  method: string | null;
  destination: 'card' | 'wallet' | null;
  case: { id: string; number: string } | null;
  /** Seller's payout for the order (stopped by the refund). */
  seller_payout: number | null;
};

const titleCase = (s: string) => s.trim().charAt(0).toUpperCase() + s.trim().slice(1).toLowerCase();

/** "Visa ending 4242", "Bank transfer", "USSD", "Card" from a Paystack payment row. */
const methodLabelOf = (tx: { gateway_response: unknown; payment_method: string | null } | undefined, wallet: boolean) => {
  if (!tx) return wallet ? 'Wallet' : null;
  const raw = (tx.gateway_response ?? {}) as Record<string, any>;
  const gr = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, any>;
  const auth = gr.authorization ?? {};
  const last4 = auth.last4;
  const brand = auth.card_type ?? auth.brand;
  if (last4) return `${brand ? titleCase(String(brand)) : 'Card'} ending ${last4}`;
  const m = payMethodOf(String(gr.channel ?? tx.payment_method ?? ''));
  return m === 'bank_transfer' ? 'Bank transfer' : m === 'ussd' ? 'USSD' : m === 'card' ? 'Card' : 'Paystack';
};

type PayTx = { order_id: string; gateway_reference: string | null; gateway_response: unknown; payment_method: string | null; amount: unknown; updated_at: Date | null };

const payTxFor = async (orderIds: string[]) => {
  if (!orderIds.length) return new Map<string, PayTx>();
  const rows = await prisma.$queryRaw<PayTx[]>`
    SELECT DISTINCT ON (metadata->>'order_id') metadata->>'order_id' AS order_id, gateway_reference, gateway_response,
      payment_method, amount, ${UTC_UPDATED_AT} AS updated_at
    FROM payment_transactions
    WHERE status = 'success' AND metadata->>'order_id' = ANY(${orderIds}::text[])
    ORDER BY metadata->>'order_id', updated_at DESC`;
  return new Map(rows.map(r => [r.order_id, r]));
};

const refundOrderSelect = {
  id: true,
  orderNumber: true,
  totalAmount: true,
  deliveryFee: true,
  platformFee: true,
  sellerPayout: true,
  paymentStatus: true,
  payoutStatus: true,
  fulfillmentStatus: true,
  failedChoice: true,
  failedChoiceAt: true,
  returnedToSellerAt: true,
  createdAt: true,
  buyer: { select: { id: true, fullName: true, email: true } },
  seller: { select: { id: true, fullName: true, businessName: true } },
  auction: { select: { gadget: { select: { title: true } } } },
  disputes: {
    where: { outcome: 'refund' },
    select: {
      id: true,
      caseNumber: true,
      disputeType: true,
      description: true,
      findings: true,
      status: true,
      createdAt: true,
      decidedAt: true,
      resolvedAt: true,
      resolver: { select: { fullName: true } },
      return: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
  events: { where: { kind: 'payment' }, select: { status: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.OrderSelect;

type RefundOrder = Prisma.OrderGetPayload<{ select: typeof refundOrderSelect }>;

const disputeWords = (t: string) => t.replace(/_/g, ' ');

const reasonOf = (o: RefundOrder) => {
  const d = o.disputes[0];
  if (d) {
    const text = d.description.trim().replace(/\s+/g, ' ');
    return `Case ${caseLabel(d.caseNumber)} · ${text.length > 60 ? `${text.slice(0, 57)}…` : text || disputeWords(d.disputeType)}`;
  }
  if (o.failedChoice === 'collect' || o.failedChoice === 'deliver') return 'Failed hub inspection';
  if (o.fulfillmentStatus === 'cancelled') return 'Order cancelled by our team';
  return 'Marked refunded by our team';
};

/** Where the order's refund is: waiting for the item, being sent, done. */
const orderRefundStatus = (o: RefundOrder): RefundTab => {
  if (o.paymentStatus === 'refunded') return 'done';
  const r = o.disputes[0]?.return;
  return r?.status === 'received' ? 'processing' : 'waiting';
};

const refundedAtOf = (o: RefundOrder) =>
  [...o.events].reverse().find(e => e.status === 'refunded')?.createdAt ?? o.disputes[0]?.return?.refundedAt ?? null;

type OrphanTx = {
  id: string;
  gateway_reference: string | null;
  amount: unknown;
  payment_method: string | null;
  gateway_response: unknown;
  metadata: Record<string, any> | null;
  updated_at: Date | null;
  created_at: Date | null;
  user_id: string | null;
  full_name: string | null;
};

/** Payments we couldn't use (paid twice, too late…), refunded by handleOrphanCharge. */
const orphanRefunds = () =>
  prisma.$queryRaw<OrphanTx[]>`
    SELECT p.id, p.gateway_reference, p.amount, p.payment_method, p.gateway_response, p.metadata,
      timezone('UTC', p.updated_at::timestamptz) AS updated_at, p.created_at, p.user_id, u.full_name
    FROM payment_transactions p LEFT JOIN users u ON u.id = p.user_id
    WHERE p.metadata->'orphan_refund' IS NOT NULL
    ORDER BY p.updated_at DESC`;

const orphanRow = (p: OrphanTx): RefundRow => {
  const meta = p.metadata ?? {};
  const failed = !!meta.orphan_refund?.error;
  const orderNumber = typeof meta.order_number === 'string' ? meta.order_number : null;
  const orderId = typeof meta.order_id === 'string' && UUID.test(meta.order_id) ? meta.order_id : null;
  return {
    key: `p-${p.id}`,
    code: p.gateway_reference ? `RF-${p.gateway_reference.slice(-6).toUpperCase()}` : 'RF-—',
    status: failed ? 'failed' : 'done',
    at: iso(p.updated_at ?? p.created_at),
    order: orderId && orderNumber ? { id: orderId, number: orderNumber, title: null } : null,
    buyer: p.user_id ? { id: p.user_id, name: p.full_name ?? 'Buyer' } : null,
    reason: failed ? `Extra payment · refund didn't start` : 'Extra payment we didn’t need',
    amount: round2(num(p.amount)),
    method: methodLabelOf(p, false),
    destination: 'card',
    case: null,
    seller_payout: null,
  };
};

const refundRowOf = (o: RefundOrder, tx: PayTx | undefined, walletRefunded: boolean): RefundRow => {
  const d = o.disputes[0];
  const status = orderRefundStatus(o);
  const destination: RefundRow['destination'] =
    d?.return?.refundDestination === 'card' || d?.return?.refundDestination === 'wallet'
      ? d.return.refundDestination
      : walletRefunded
        ? 'wallet'
        : tx
          ? 'card'
          : status === 'done'
            ? null
            : 'wallet';
  return {
    key: `o-${o.id}`,
    code: refundCode(o.orderNumber),
    status,
    at: iso(status === 'done' ? refundedAtOf(o) : (d?.decidedAt ?? d?.resolvedAt ?? d?.createdAt ?? null)),
    order: { id: o.id, number: o.orderNumber, title: o.auction?.gadget?.title ?? null },
    buyer: o.buyer ? { id: o.buyer.id, name: o.buyer.fullName } : null,
    reason: reasonOf(o),
    amount: round2(num(o.totalAmount)),
    method: methodLabelOf(tx, !tx),
    destination,
    case: d ? { id: d.id, number: caseLabel(d.caseNumber) } : null,
    seller_payout: round2(num(o.sellerPayout)),
  };
};

const loadRefunds = async () => {
  const [orders, orphans] = await Promise.all([
    prisma.order.findMany({
      where: {
        OR: [
          { paymentStatus: 'refunded' },
          { paymentStatus: 'paid', disputes: { some: { outcome: 'refund' } } },
        ],
      },
      select: refundOrderSelect,
    }),
    orphanRefunds(),
  ]);
  const [payTx, walletRefunds] = await Promise.all([
    payTxFor(orders.map(o => o.id)),
    orders.length
      ? prisma.walletTransaction.findMany({
          where: { reference: { in: orders.map(o => o.orderNumber) }, transactionType: 'refund', status: 'completed' },
          select: { reference: true },
        })
      : Promise.resolve([]),
  ]);
  const walletRefunded = new Set(walletRefunds.map(w => w.reference));
  const rows = orders.map(o => refundRowOf(o, payTx.get(o.id), walletRefunded.has(o.orderNumber)));
  return [...rows, ...orphans.map(orphanRow)].sort((a, b) => (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0));
};

export const listRefunds = async (tab: RefundTab, search: string | undefined, p: Page, now = new Date()) => {
  const all = await loadRefunds();
  const week = lagosWeekStart(now).getTime();
  const q = search?.trim().toLowerCase();
  const of = (t: RefundTab) => all.filter(r => r.status === t);
  const thisWeek = of('done').filter(r => r.at && Date.parse(r.at) >= week);
  const sum = (rows: RefundRow[]) => round2(rows.reduce((s, r) => s + r.amount, 0));
  const shown = of(tab).filter(
    r => !q || [r.code, r.order?.number, r.order?.title, r.buyer?.name, r.reason].some(v => v?.toLowerCase().includes(q))
  );
  return {
    ...slicePage(shown, p),
    counts: { waiting: of('waiting').length, processing: of('processing').length, done: of('done').length, failed: of('failed').length },
    stats: {
      waiting: { amount: sum(of('waiting')), count: of('waiting').length },
      processing: { amount: sum(of('processing')), count: of('processing').length },
      refunded_this_week: {
        amount: sum(thisWeek),
        count: thisWeek.length,
        buyers: new Set(thisWeek.map(r => r.buyer?.id).filter(Boolean)).size,
      },
      taken_from_sellers_this_week: {
        amount: round2(thisWeek.reduce((s, r) => s + (r.seller_payout ?? 0), 0)),
        count: thisWeek.filter(r => r.seller_payout != null).length,
      },
    },
  };
};

export const getRefund = async (key: string) => {
  const [kind, id] = [key.slice(0, 2), key.slice(2)];
  if (!UUID.test(id) || (kind !== 'o-' && kind !== 'p-')) throw new MoneyError('Refund not found', 404);

  if (kind === 'p-') {
    const [p] = await prisma.$queryRaw<OrphanTx[]>`
      SELECT p.id, p.gateway_reference, p.amount, p.payment_method, p.gateway_response, p.metadata,
        timezone('UTC', p.updated_at::timestamptz) AS updated_at, p.created_at, p.user_id, u.full_name
      FROM payment_transactions p LEFT JOIN users u ON u.id = p.user_id
      WHERE p.id = ${id}::uuid AND p.metadata->'orphan_refund' IS NOT NULL`;
    if (!p) throw new MoneyError('Refund not found', 404);
    const row = orphanRow(p);
    const meta = p.metadata ?? {};
    const error = typeof meta.orphan_refund?.error === 'string' ? meta.orphan_refund.error : null;
    return {
      ...row,
      kind: 'extra_payment' as const,
      asked_by: 'Automatic',
      seller: null,
      order_detail: null,
      case_detail: null,
      payment: { method: row.method, reference: p.gateway_reference, paid_at: iso(p.created_at), amount: row.amount },
      refund: {
        destination: 'card' as const,
        reference: meta.orphan_refund?.id ? `PSR-${meta.orphan_refund.id}` : null,
        paystack_status: typeof meta.orphan_refund?.status === 'string' ? meta.orphan_refund.status : null,
        refunded_at: row.status === 'done' ? row.at : null,
        received_at: null,
        return_status: null,
        return_method: null,
      },
      split: { back_to_buyer: row.amount, from_seller_payout: 0, from_fee: 0, from_delivery: 0, unused_payment: row.amount },
      item: null,
      error,
      timeline: [
        { label: 'Payment came in', sub: p.gateway_reference, at: iso(p.created_at), state: 'done' as const },
        { label: "We didn't need it", sub: 'Its order was already paid or had moved on', at: null, state: 'done' as const },
        error
          ? { label: "Refund didn't start", sub: `${error}. Refund it in the Paystack dashboard.`, at: iso(p.updated_at), state: 'failed' as const }
          : { label: 'Sent back through Paystack', sub: meta.orphan_refund?.id ? `PSR-${meta.orphan_refund.id}` : null, at: iso(p.updated_at), state: 'done' as const },
      ],
    };
  }

  const o = await prisma.order.findUnique({ where: { id }, select: refundOrderSelect });
  if (!o || !(o.paymentStatus === 'refunded' || o.disputes.length)) throw new MoneyError('Refund not found', 404);
  const [payTx, walletRefund] = await Promise.all([
    payTxFor([o.id]),
    prisma.walletTransaction.findFirst({
      where: { reference: o.orderNumber, transactionType: 'refund', status: 'completed' },
      select: { createdAt: true },
    }),
  ]);
  const tx = payTx.get(o.id);
  const row = refundRowOf(o, tx, !!walletRefund);
  const d = o.disputes[0];
  const ret = d?.return ?? null;
  const paidAt = o.events.find(e => e.status === 'paid')?.createdAt ?? tx?.updated_at ?? null;
  const refundedAt = row.status === 'done' ? refundedAtOf(o) ?? walletRefund?.createdAt ?? null : null;
  const kindOf = d ? 'case' : o.failedChoice === 'collect' || o.failedChoice === 'deliver' ? 'hub' : 'team';
  const sale = saleOf(o);
  const destinationWords = row.destination === 'wallet' ? 'their wallet' : row.method ? row.method : 'the card or account they paid with';

  const timeline: TimelineStep[] = [];
  if (d) {
    timeline.push({
      label: `Case ${caseLabel(d.caseNumber)} opened`,
      sub: d.description.length > 90 ? `${d.description.slice(0, 87)}…` : d.description,
      at: iso(d.createdAt),
      state: 'done',
    });
    timeline.push({
      label: 'Decision: refund the buyer',
      sub: d.resolver?.fullName ?? null,
      at: iso(d.decidedAt ?? d.resolvedAt),
      state: 'done',
    });
    timeline.push({
      label: 'Item back at the hub',
      sub: ret?.receivedAt ? null : 'The refund goes as soon as the hub marks it received',
      at: iso(ret?.receivedAt),
      state: ret?.receivedAt ? 'done' : 'current',
    });
  } else if (kindOf === 'hub') {
    timeline.push({ label: 'Failed hub inspection', sub: 'The item was kept back, not sent to the buyer', at: iso(o.failedChoiceAt), state: 'done' });
  } else {
    timeline.push({ label: kindOf === 'team' && o.fulfillmentStatus === 'cancelled' ? 'Order cancelled by our team' : 'Marked refunded by our team', sub: null, at: null, state: 'done' });
  }
  if (row.status === 'done') {
    timeline.push({
      label: row.destination === 'wallet' ? 'Put in their wallet' : 'Sent back through Paystack',
      sub: ret?.refundReference ?? null,
      at: iso(refundedAt),
      state: 'done',
    });
    timeline.push(
      row.destination === 'wallet'
        ? { label: "In the buyer's wallet", sub: 'They can spend it or withdraw it', at: iso(refundedAt), state: 'done' }
        : { label: "In the buyer's account", sub: 'Banks usually take 3–5 working days', at: null, state: 'upcoming' }
    );
  } else if (row.status === 'processing') {
    timeline.push({
      label: 'Refund being sent',
      sub: ret?.refundReference ? `Started at Paystack (${ret.refundReference}). Check it in Paystack before trying again.` : 'Started',
      at: null,
      state: 'current',
    });
  } else {
    timeline.push({ label: 'Refund sent', sub: `Back to ${destinationWords}`, at: null, state: 'upcoming' });
  }

  return {
    ...row,
    kind: kindOf,
    asked_by: d ? (d.resolver?.fullName ?? 'Our team') : kindOf === 'hub' ? 'Hub check' : 'Our team',
    seller: o.seller ? sellerRef(o.seller) : null,
    order_detail: {
      id: o.id,
      number: o.orderNumber,
      title: o.auction?.gadget?.title ?? null,
      total: round2(num(o.totalAmount)),
      sale,
      platform_fee: round2(num(o.platformFee)),
      delivery_fee: round2(num(o.deliveryFee)),
      seller_payout: round2(num(o.sellerPayout)),
      payout_status: o.payoutStatus,
      buyer_email: o.buyer?.email ?? null,
    },
    case_detail: d
      ? {
          id: d.id,
          number: caseLabel(d.caseNumber),
          type: disputeWords(d.disputeType),
          findings: d.findings,
          opened_at: iso(d.createdAt),
          decided_at: iso(d.decidedAt ?? d.resolvedAt),
        }
      : null,
    payment: { method: row.method, reference: tx?.gateway_reference ?? (row.method === 'Wallet' ? 'Wallet' : null), paid_at: iso(paidAt), amount: round2(num(o.totalAmount)) },
    refund: {
      destination: row.destination,
      reference: ret?.refundReference ?? (row.status === 'done' && row.destination === 'wallet' ? o.orderNumber : null),
      paystack_status: null,
      refunded_at: iso(refundedAt),
      received_at: iso(ret?.receivedAt),
      return_status: ret?.status ?? null,
      return_method: ret?.method ?? null,
    },
    split: {
      back_to_buyer: round2(num(o.totalAmount)),
      from_seller_payout: round2(num(o.sellerPayout)),
      from_fee: round2(num(o.platformFee)),
      from_delivery: round2(num(o.deliveryFee)),
      unused_payment: 0,
    },
    item: ret?.returnedToSellerAt || o.returnedToSellerAt
      ? `Returned to ${o.seller?.businessName?.trim() || o.seller?.fullName || 'the seller'}`
      : ret?.receivedAt
        ? 'At the hub'
        : d
          ? 'With the buyer'
          : kindOf === 'hub'
            ? 'At the hub (failed check)'
            : null,
    error: null as string | null,
    timeline,
  };
};

/* ---------------- Payment settings (read-only) ---------------- */

export const getPaymentSettings = () => {
  const { secretKey, publicKey, webhookUrl } = config.paystack;
  const mode = paystackModeOf(secretKey);
  const publicMode = publicKey.startsWith('pk_live_') ? 'live' : publicKey.startsWith('pk_test_') ? 'test' : 'not_set';
  return {
    paystack: {
      mode,
      keys_match: mode === 'not_set' || publicMode === 'not_set' ? null : mode === publicMode,
      public_key: maskKey(publicKey),
      secret_key: maskKey(secretKey),
      webhook_url: webhookUrl || null,
      webhook_path: `/api/${config.apiVersion}/webhooks/paystack`,
      /** We don't keep a record of webhook arrivals yet. */
      webhook_last_event_at: null as string | null,
      payouts_live: sellerPayoutsLive(),
    },
    methods: [
      { key: 'card', label: 'Card', note: 'Paystack checkout, and cards buyers saved', on: true },
      { key: 'bank_transfer', label: 'Bank transfer', note: 'Paystack gives the buyer a one-time account number', on: true },
      { key: 'ussd', label: 'USSD', note: Object.entries(USSD_BANKS).map(([code, bank]) => `${bank} *${code}#`).join(', '), on: true },
      { key: 'wallet', label: 'Wallet', note: 'Money the buyer already added to their wallet', on: true },
      { key: 'bank_app', label: 'Pay with bank app', note: 'Not built', on: false },
    ],
    schedule: {
      run_hour: PAYOUT_HOUR,
      time_zone: 'Lagos',
      every_day: true,
      smallest_payout: 0,
      auto_release_hours: CONFIRM_WINDOW_HOURS,
      pay_window_hours: ORDER_PAYMENT_EXPIRY_HOURS,
      first_payout_hold_hours: null as number | null,
      pause_after_account_change_days: PAYOUT_HOLD_DAYS,
    },
    limits: { payout_over: null as number | null, run_over: null as number | null, refund_over: null as number | null },
  };
};

