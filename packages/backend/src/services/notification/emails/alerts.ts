/**
 * The email for an in-app alert (createNotification's email channel): the designed template for
 * that alert when there is one, filled from the database, else the alert's own words in the
 * same layout. Returning null means "no email for this one" (the push and in-app alert still go).
 */
import prisma from '../../../config/prisma';
import logger from '../../../utils/logger';
import { CHANGE_REASONS, CONDITION_GRADES, platformFeeFor } from '@gadget-bidding/shared';
import { FooterKind, RenderedEmail, timeRange, when } from './kit';
import { links } from './links';
import { unsubscribeUrl } from './unsubscribe';
import * as buyer from './buyer';
import * as seller from './seller';
import { genericAlertEmail } from './generic';

export interface AlertContext {
  userId: string;
  role?: string | null;
  type: string;
  title: string;
  message: string;
  data: Record<string, any>;
  now?: Date;
}

const num = (v: unknown): number => {
  const n = Number(typeof v === 'object' && v !== null && 'toString' in v ? String(v) : v);
  return Number.isFinite(n) ? n : 0;
};
const firstImage = (images?: string[] | null) => (images && images.length ? images[0] : null);
const gradeLabel = (condition?: string | null) => CONDITION_GRADES.find(g => g.key === condition)?.label ?? null;
const HOUR = 3_600_000;

/** Bid alerts the unsubscribe link turns off (outbid, ending soon, auto-bid max). */
const BID_ALERT_TYPES = new Set(['outbid', 'auction_ending_soon']);

/* ---------------- Shared lookups ---------------- */

const orderForEmail = (id: string) =>
  prisma.order.findUnique({
    where: { id },
    select: {
      id: true,
      orderNumber: true,
      auctionId: true,
      totalAmount: true,
      deliveryFee: true,
      deliveryMethod: true,
      sellerPayout: true,
      platformFee: true,
      createdAt: true,
      paymentDueAt: true,
      offerExpiresAt: true,
      shippingAddress: true,
      inspection: true,
      auction: { select: { totalBids: true, gadget: { select: { title: true, images: true } } } },
    },
  });
type EmailOrder = NonNullable<Awaited<ReturnType<typeof orderForEmail>>>;

const itemOf = (o: EmailOrder) => ({ title: o.auction?.gadget?.title ?? 'Your gadget', imageUrl: firstImage(o.auction?.gadget?.images) });

const boughtNowOf = async (auctionId: string | null) =>
  !!auctionId && !!(await prisma.bid.findFirst({ where: { auctionId, isBuyNow: true }, select: { id: true } }));

/** Who gets it if they don't pay: an earlier bidder (second chance), else the seller. Buy-now always goes back to the seller. */
const unpaidOf = async (auctionId: string | null, userId: string, boughtNow: boolean): Promise<buyer.Unpaid> => {
  if (boughtNow || !auctionId) return 'seller';
  const other = await prisma.bid.findFirst({ where: { auctionId, bidderId: { not: userId } }, select: { id: true } });
  return other ? 'next_bidder' : 'seller';
};

const payByOf = async (o: EmailOrder) => {
  const { paymentDueOf } = await import('../../order/order.service');
  return paymentDueOf(o) ?? new Date((o.createdAt ?? new Date()).getTime() + 24 * HOUR);
};

/** "Visa ending 4242", or the account they paid from; null = wallet. */
const refundTarget = async (o: { id: string; orderNumber: string }): Promise<buyer.RefundTo> => {
  const { paymentMethodLabel } = await import('../../order/order.service');
  const label = await paymentMethodLabel(o.id, o.orderNumber);
  if (label === 'Wallet') return { card: null };
  if (!label || label === 'Bank transfer' || label === 'USSD') return { card: 'The account you paid from' };
  return { card: label };
};

/* ---------------- Buyer ---------------- */

const outbid = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const auctionId = c.data.auctionId as string | undefined;
  if (!auctionId) return undefined;
  const a = await prisma.auction.findUnique({
    where: { id: auctionId },
    select: { currentPrice: true, bidIncrement: true, endTime: true, gadget: { select: { title: true, images: true, condition: true } } },
  });
  if (!a?.gadget) return undefined;
  const highest = num(c.data.newHighestBid) || num(a.currentPrice);
  const next = num(c.data.nextBid) || highest + (num(a.bidIncrement) || 100);
  const mine = await prisma.bid.aggregate({ where: { auctionId, bidderId: c.userId }, _max: { amount: true } });
  const yourBid = num(mine._max.amount);
  return buyer.outbidEmail({
    auctionId,
    title: a.gadget.title,
    imageUrl: firstImage(a.gadget.images),
    condition: gradeLabel(a.gadget.condition),
    endsAt: a.endTime,
    yourBid: yourBid && yourBid < highest ? yourBid : null,
    highestBid: highest,
    nextBid: next,
    autoBidMax: c.data.autoBidMax != null ? num(c.data.autoBidMax) : null,
    unsubscribeUrl: unsubscribeUrl(c.userId),
    now: c.now,
  });
};

/** Only the 1-hour reminder, only to bidders who aren't winning (the email says so). */
const endingSoon = async (c: AlertContext): Promise<RenderedEmail | null> => {
  const auctionId = c.data.auctionId as string | undefined;
  if (!auctionId || c.data.reminder !== '1h') return null;
  const [a, top, mine] = await Promise.all([
    prisma.auction.findUnique({
      where: { id: auctionId },
      select: {
        currentPrice: true,
        bidIncrement: true,
        endTime: true,
        totalBids: true,
        autoExtendEnabled: true,
        autoExtendMinutes: true,
        gadget: { select: { title: true, images: true } },
      },
    }),
    prisma.bid.findFirst({ where: { auctionId }, orderBy: [{ amount: 'desc' }, { bidTime: 'asc' }], select: { bidderId: true } }),
    prisma.bid.aggregate({ where: { auctionId, bidderId: c.userId }, _max: { amount: true } }),
  ]);
  const myTop = num(mine._max.amount);
  if (!a?.gadget || !myTop || top?.bidderId === c.userId) return null;
  const highest = num(a.currentPrice);
  return buyer.endingNotWinningEmail({
    auctionId,
    title: a.gadget.title,
    imageUrl: firstImage(a.gadget.images),
    highestBid: highest,
    bidCount: a.totalBids ?? 0,
    yourTopBid: myTop,
    nextBid: highest + (num(a.bidIncrement) || 100),
    endsAt: a.endTime,
    extendMinutes: a.autoExtendEnabled === false ? 0 : a.autoExtendMinutes ?? 0,
    unsubscribeUrl: unsubscribeUrl(c.userId),
    now: c.now,
  });
};

const won = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const item = itemOf(o);
  const price = num(o.totalAmount) - num(o.deliveryFee);
  if (c.data.secondChance) {
    return buyer.secondChanceEmail({
      ...item,
      orderId: o.id,
      yourBid: num(c.data.amount) || price,
      offerEndsAt: o.offerExpiresAt ?? new Date((c.now ?? new Date()).getTime() + 12 * HOUR),
      now: c.now,
    });
  }
  const boughtNow = await boughtNowOf(o.auctionId);
  return buyer.wonEmail({
    ...item,
    orderId: o.id,
    orderNumber: o.orderNumber,
    winningBid: price,
    deliveryFee: num(o.deliveryFee),
    payBy: await payByOf(o),
    boughtNow,
    unpaid: await unpaidOf(o.auctionId, c.userId, boughtNow),
    now: c.now,
  });
};

const payReminder = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const boughtNow = await boughtNowOf(o.auctionId);
  return buyer.payReminderEmail({
    ...itemOf(o),
    orderId: o.id,
    orderNumber: o.orderNumber,
    winningBid: num(o.totalAmount) - num(o.deliveryFee),
    deliveryFee: num(o.deliveryFee),
    total: num(o.totalAmount),
    payBy: await payByOf(o),
    boughtNow,
    unpaid: await unpaidOf(o.auctionId, c.userId, boughtNow),
    now: c.now,
  });
};

const receipt = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const { paymentMethodLabel } = await import('../../order/order.service');
  const [user, tx, paidWith, boughtNow] = await Promise.all([
    prisma.user.findUnique({ where: { id: c.userId }, select: { fullName: true } }),
    prisma.paymentTransaction.findFirst({
      where: { status: 'success', metadata: { path: ['order_id'], equals: o.id } },
      orderBy: { updatedAt: 'desc' },
      select: { gatewayReference: true },
    }),
    paymentMethodLabel(o.id, o.orderNumber),
    boughtNowOf(o.auctionId),
  ]);
  return buyer.receiptEmail(
    {
      firstName: user?.fullName?.split(' ')[0] || null,
      orderId: o.id,
      orderNumber: o.orderNumber,
      itemTitle: itemOf(o).title,
      itemAmount: num(o.totalAmount) - num(o.deliveryFee),
      boughtNow,
      deliveryFee: num(o.deliveryFee),
      deliveryMethod: o.deliveryMethod === 'pickup' ? 'pickup' : 'delivery',
      total: num(o.totalAmount),
      paidWith: paidWith ? (paidWith.includes('ending') ? `${paidWith} via Paystack` : paidWith) : null,
      paidAt: c.now ?? new Date(),
      reference: tx?.gatewayReference ?? null,
    },
    { kind: 'alerts', what: 'order' }
  );
};

const addressLine = (raw: unknown): string | null => {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const parts = [a.address_line1, a.area ?? a.city].filter(v => typeof v === 'string' && v.trim()) as string[];
  return parts.length ? parts.join(', ') : null;
};

const onTheWay = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const job = await prisma.riderJob.findFirst({
    where: { orderId: o.id, kind: 'delivery' },
    orderBy: { createdAt: 'desc' },
    select: { windowStart: true, windowEnd: true },
  });
  const insp = (o.inspection ?? {}) as { total?: number };
  const arriving =
    job?.windowStart && job.windowEnd ? `${when(job.windowStart, c.now).split(' · ')[0]} · ${timeRange(job.windowStart, job.windowEnd)}` : null;
  return buyer.onTheWayEmail({
    ...itemOf(o),
    orderId: o.id,
    orderNumber: o.orderNumber,
    checksPassed: typeof insp.total === 'number' && insp.total > 0 ? insp.total : 7,
    arriving,
    address: o.deliveryMethod === 'pickup' ? null : addressLine(o.shippingAddress),
  });
};

const delivered = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.action !== 'confirm_delivery') return undefined;
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  return buyer.deliveredConfirmEmail({ ...itemOf(o), orderId: o.id, orderNumber: o.orderNumber, deliveredAt: c.now ?? new Date(), now: c.now });
};

const caseUpdate = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'refund_decided' && c.data.kind !== 'refund_sent') return undefined;
  const d = c.data.disputeId
    ? await prisma.dispute.findUnique({
        where: { id: c.data.disputeId },
        select: { caseNumber: true, createdAt: true, findings: true, orderId: true },
      })
    : null;
  const o = d?.orderId ? await orderForEmail(d.orderId) : null;
  if (!d || !o) return undefined;
  const { caseLabel, RETURN_WINDOW_DAYS } = await import('../../buyer/case.service');
  const label = caseLabel(d.caseNumber);
  if (c.data.kind === 'refund_decided') {
    return buyer.caseRefundEmail({
      ...itemOf(o),
      disputeId: c.data.disputeId,
      caseLabel: label,
      orderNumber: o.orderNumber,
      reportedAt: d.createdAt ?? new Date(),
      amount: num(o.totalAmount),
      refund: await refundTarget(o),
      finding: d.findings,
      returnDays: RETURN_WINDOW_DAYS,
    });
  }
  return buyer.refundSentEmail({
    title: itemOf(o).title,
    amount: num(c.data.amount) || num(o.totalAmount),
    refund: c.data.destination === 'card' ? await refundTarget(o) : { card: null },
    reference: c.data.reference ?? null,
    why: `after reviewing case ${label}`,
  });
};

const refundSent = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o || !c.data.amount) return undefined;
  return buyer.refundSentEmail({
    title: itemOf(o).title,
    amount: num(c.data.amount),
    refund: c.data.destination === 'wallet' ? { card: null } : await refundTarget(o),
    reference: c.data.reference ?? null,
    why: c.data.kind === 'hub_refund' ? "because it didn't pass our hub check" : 'because the order was cancelled',
  });
};

const biddingPaused = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (!c.data.pausedUntil) return undefined;
  const { MISSED_PAYMENT_LOOKBACK_DAYS } = await import('../../order/order.service');
  const since = new Date((c.now ?? new Date()).getTime() - MISSED_PAYMENT_LOOKBACK_DAYS * 24 * HOUR);
  const misses = await prisma.missedPayment.findMany({
    where: { userId: c.userId, createdAt: { gte: since } },
    orderBy: { createdAt: 'asc' },
    select: { orderNumber: true, feeAmount: true, feePaidAt: true },
  });
  if (!misses.length) return undefined;
  return buyer.biddingPausedEmail({
    missedOrders: misses.map(m => m.orderNumber),
    pausedUntil: new Date(c.data.pausedUntil),
    feesDue: misses.filter(m => !m.feePaidAt).reduce((s, m) => s + num(m.feeAmount), 0),
  });
};

/* ---------------- Seller ---------------- */

const sold = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'sold') return undefined;
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const { HUB_INFO } = await import('../../seller/hub.service');
  const price = num(o.totalAmount) - num(o.deliveryFee);
  const fee = o.platformFee != null ? num(o.platformFee) : platformFeeFor(price);
  return seller.soldEmail({
    ...itemOf(o),
    orderId: o.id,
    orderNumber: o.orderNumber,
    bidCount: o.auction?.totalBids ?? 0,
    boughtNow: await boughtNowOf(o.auctionId),
    price,
    fee,
    payout: num(o.sellerPayout),
    dropOffBy: c.data.dropoff_due_at ? new Date(c.data.dropoff_due_at) : new Date((c.now ?? new Date()).getTime() + 24 * HOUR),
    hubHours: HUB_INFO.hours,
    now: c.now,
  });
};

const payout = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'payout' || !c.data.payout_id) return undefined;
  const b = await prisma.sellerPayout.findUnique({
    where: { id: c.data.payout_id },
    select: {
      amount: true,
      chargesTotal: true,
      reference: true,
      bankName: true,
      accountLast4: true,
      accountName: true,
      paidAt: true,
      failureReason: true,
      orders: { select: { orderNumber: true, sellerPayout: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!b) return undefined;
  if (c.data.status === 'failed') {
    return seller.payoutBouncedEmail({ amount: num(b.amount), reference: b.reference, bankName: b.bankName, reason: b.failureReason });
  }
  if (c.data.status !== 'paid') return undefined;
  const orders = b.orders.length ? b.orders.map(o => ({ orderNumber: o.orderNumber, amount: num(o.sellerPayout) })) : [];
  return seller.payoutSentEmail({
    amount: num(b.amount),
    orders,
    charges: num(b.chargesTotal),
    bankName: b.bankName ?? 'Your bank',
    last4: b.accountLast4 ?? '····',
    accountName: b.accountName ?? '',
    reference: b.reference,
    paidAt: b.paidAt ?? c.now ?? new Date(),
  });
};

const application = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  const app = await prisma.sellerApplication.findFirst({
    where: { userId: c.userId },
    orderBy: { updatedAt: 'desc' },
    select: { businessName: true, registrationNumber: true, registrationType: true, documents: true, numberCheck: true, teamNote: true, rejectReason: true, decidedAt: true },
  });
  if (!app) return undefined;
  const { DOCUMENT_LABELS, REAPPLY_AFTER_DAYS } = await import('../../seller/sellerApplication.service');
  if (c.data.status === 'approved') {
    const [{ sellerCode }, u] = await Promise.all([
      import('../../buyer/sellerSummary.service'),
      prisma.user.findUnique({ where: { id: c.userId }, select: { payoutBankName: true, payoutAccountNumber: true } }),
    ]);
    return seller.sellerApprovedEmail({
      business: app.businessName ?? 'your business',
      regNumber: app.registrationNumber
        ? /^[A-Za-z]/.test(app.registrationNumber)
          ? app.registrationNumber
          : `${(app.registrationType || 'RC').toUpperCase()} ${app.registrationNumber}`
        : null,
      sellerCode: sellerCode(c.userId),
      payoutTo: u?.payoutBankName && u.payoutAccountNumber ? `${u.payoutBankName} ····${u.payoutAccountNumber.slice(-4)}` : null,
    });
  }
  if (c.data.status === 'needs_info') {
    const docs = (app.documents ?? {}) as Record<string, { status?: string; note?: string | null }>;
    const fixes = Object.entries(docs)
      .filter(([, d]) => d?.status === 'needs_fix')
      .map(([k, d]) => ({ label: (DOCUMENT_LABELS as Record<string, string>)[k] ?? 'A document', note: d.note ?? null }));
    if (app.numberCheck === 'not_matched') fixes.push({ label: 'Registration number', note: "It didn't match the CAC record." });
    return seller.sellerNeedsInfoEmail({ fixes, teamNote: app.teamNote });
  }
  if (c.data.status === 'rejected' && app.rejectReason) {
    return seller.sellerRejectedEmail({
      reason: app.rejectReason,
      reapplyFrom: new Date((app.decidedAt ?? new Date()).getTime() + REAPPLY_AFTER_DAYS * 24 * HOUR),
    });
  }
  return undefined;
};

const caseOpened = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'case' || !c.data.disputeId) return undefined;
  const d = await prisma.dispute.findUnique({
    where: { id: c.data.disputeId },
    select: { caseNumber: true, disputeType: true, createdAt: true, orderId: true },
  });
  const o = d?.orderId ? await orderForEmail(d.orderId) : null;
  if (!d || !o) return undefined;
  const { caseLabel, PROBLEM_LABEL } = await import('../../buyer/case.service');
  return seller.caseOpenedSellerEmail({
    ...itemOf(o),
    disputeId: c.data.disputeId,
    caseLabel: caseLabel(d.caseNumber),
    orderNumber: o.orderNumber,
    price: num(o.totalAmount) - num(o.deliveryFee),
    said: PROBLEM_LABEL[d.disputeType] ?? 'Something else',
    payoutOnHold: num(o.sellerPayout),
    replyBy: c.data.respond_by ? new Date(c.data.respond_by) : new Date((d.createdAt ?? new Date()).getTime() + 48 * HOUR),
  });
};

const hubFailed = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.reminder !== 'hub_failed' && c.data.reminder !== 'hub_failed_again') return undefined;
  const o = c.data.orderId ? await orderForEmail(c.data.orderId) : null;
  if (!o) return undefined;
  const { FAILED_CHECK } = await import('../../seller/listingGate.service');
  const insp = (o.inspection ?? {}) as { checks?: { key?: string; label?: string; passed?: boolean }[]; note?: string | null };
  const failed = (insp.checks ?? [])
    .filter(ch => ch.passed === false)
    .map(ch => (ch.key && FAILED_CHECK[ch.key]) || ch.label)
    .filter(Boolean) as string[];
  const found = [failed.join('; '), insp.note?.trim()].filter(Boolean).join('. ') || "It doesn't match the listing.";
  return seller.inspectionFailedEmail({ ...itemOf(o), orderId: o.id, orderNumber: o.orderNumber, found, again: c.data.reminder === 'hub_failed_again' });
};

const listingLive = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'approved' || !c.data.auctionId) return undefined;
  const a = await prisma.auction.findUnique({
    where: { id: c.data.auctionId },
    select: {
      id: true,
      status: true,
      startingPrice: true,
      startTime: true,
      endTime: true,
      gadget: { select: { title: true, images: true } },
      _count: { select: { watchers: true } },
    },
  });
  if (!a?.gadget) return undefined;
  return seller.listingLiveEmail({
    auctionId: a.id,
    title: a.gadget.title,
    imageUrl: firstImage(a.gadget.images),
    startPrice: num(a.startingPrice),
    startsAt: a.status === 'scheduled' ? a.startTime : null,
    endsAt: a.endTime,
    watching: a._count.watchers,
    now: c.now,
  });
};

const listingFixes = async (c: AlertContext): Promise<RenderedEmail | undefined> => {
  if (c.data.kind !== 'changes' || !c.data.gadgetId) return undefined;
  const g = await prisma.gadget.findUnique({
    where: { id: c.data.gadgetId },
    select: { title: true, images: true, changeReasons: true, rejectionReason: true },
  });
  if (!g) return undefined;
  const reasons = CHANGE_REASONS.filter(r => g.changeReasons.includes(r.key)).map(r => r.seller);
  // rejection_reason = the reasons' text, then the reviewer's note: keep the note as its own line.
  let rest = (g.rejectionReason ?? '').trim();
  for (const r of reasons) rest = rest.replace(r, '').trim();
  return seller.listingFixesEmail({ title: g.title, imageUrl: firstImage(g.images), fixes: rest ? [...reasons, rest] : reasons });
};

/* ---------------- Picking one ---------------- */

const designedFor = async (c: AlertContext): Promise<RenderedEmail | null | undefined> => {
  const isSeller = c.role === 'seller';
  switch (c.type) {
    case 'outbid':
      return isSeller ? undefined : outbid(c);
    case 'auction_ending_soon':
      return isSeller ? undefined : endingSoon(c);
    case 'auction_won':
      return isSeller ? undefined : won(c);
    case 'payment_reminder':
      return payReminder(c);
    case 'payment_received':
      return isSeller ? sold(c) : receipt(c);
    case 'order_shipped':
      return isSeller ? undefined : onTheWay(c);
    case 'order_delivered':
      return isSeller ? undefined : delivered(c);
    case 'dispute_updated':
      return isSeller ? undefined : caseUpdate(c);
    case 'fulfillment_updated':
      if (isSeller) return hubFailed(c);
      return c.data.kind === 'card_refund' || c.data.kind === 'hub_refund' ? refundSent(c) : undefined;
    case 'bid_defaulted':
      return isSeller ? undefined : biddingPaused(c);
    case 'seller_application':
      return application(c);
    case 'dispute_opened':
      return isSeller ? caseOpened(c) : undefined;
    case 'auction_created':
      return isSeller ? listingLive(c) : undefined;
    case 'system':
      if (!isSeller) return undefined;
      if (c.data.kind === 'payout') return payout(c);
      if (c.data.kind === 'changes') return listingFixes(c);
      return undefined;
    default:
      return undefined;
  }
};

const labelFor = (c: AlertContext): string => {
  if (c.data.orderNumber) return `Order ${c.data.orderNumber}`;
  if (c.data.kind === 'payout' || c.type.startsWith('payout')) return 'Payout';
  if (c.data.disputeId) return 'Case';
  if (c.type === 'seller_application') return 'Seller account';
  if (['outbid', 'auction_ending_soon', 'auction_won', 'auction_lost', 'auction_no_sale', 'auction_relisted'].includes(c.type)) return 'Bid alert';
  return 'Update';
};

export const genericFor = (c: AlertContext): RenderedEmail => {
  const footer: FooterKind = BID_ALERT_TYPES.has(c.type) && c.role !== 'seller'
    ? { kind: 'bids', unsubscribeUrl: unsubscribeUrl(c.userId) }
    : { kind: 'alerts' };
  return genericAlertEmail({
    title: c.title,
    message: c.message,
    label: labelFor(c),
    button: c.data.disputeId
      ? { label: 'View case', href: links.case(c.data.disputeId) }
      : c.data.orderId
        ? { label: c.role === 'seller' ? 'View sale' : 'View order', href: links.order(c.data.orderId) }
        : c.data.auctionId && c.role !== 'seller'
          ? { label: 'View auction', href: links.auction(c.data.auctionId) }
          : { label: 'Open the app', href: links.app() },
    footer,
  });
};

/** The email for this alert; null = don't email this one. Never throws: falls back to the plain layout. */
export const buildAlertEmail = async (c: AlertContext): Promise<RenderedEmail | null> => {
  try {
    const designed = await designedFor(c);
    if (designed !== undefined) return designed;
  } catch (err) {
    logger.warn(`Designed email for ${c.type} failed, sending the plain one:`, err);
  }
  return genericFor(c);
};
