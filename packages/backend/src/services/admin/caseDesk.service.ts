import { CONDITION_GRADES, SELLER_POLICY } from '@gadget-bidding/shared';
import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import { caseLabel, getCaseForTeam } from '../buyer/case.service';
import { sellerCode } from '../buyer/sellerSummary.service';
import { paymentMethodLabel } from '../order/order.service';
import { IN_REVIEW, caseChip, caseTab, decisionDueAt, sellerReplyBy, type CaseTab } from './caseDesk.logic';
import { dueSoonBefore, overdueBefore, queueSummary, reviewTiming } from './reviewTargets';

/**
 * The Disputes desk (admin › Disputes): the three tabs with their counts, and what the case page
 * shows around the case itself (people, money, order, timeline, who's handling it). Decisions,
 * messages, returns and refunds stay in case.service (the same paths as before).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown) => (v == null ? 0 : Number(String(v)));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;

const PROBLEM_LABEL: Record<string, string> = {
  item_not_as_described: 'Not as described',
  not_working: "It doesn't work properly",
  missing_parts: 'Missing parts',
  wrong_item: 'Wrong item',
  item_damaged: 'Damaged in delivery',
  item_not_received: "It hasn't arrived",
  fraud: 'Something seems wrong',
  other: 'Something else',
};

export class CaseDeskError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

/** Prisma filter for a tab (same rule as caseTab). */
const tabWhere = (tab: CaseTab, now: Date): Prisma.DisputeWhereInput => {
  const replyCutoff = new Date(now.getTime() - SELLER_POLICY.caseReplyHours * 3_600_000);
  const waiting: Prisma.DisputeWhereInput = {
    status: { in: IN_REVIEW },
    sellerRepliedAt: null,
    sellerAcceptedAt: null,
    createdAt: { gt: replyCutoff },
  };
  if (tab === 'waiting') return waiting;
  if (tab === 'open') return { status: { in: IN_REVIEW }, NOT: waiting };
  return { status: { notIn: IN_REVIEW } };
};

const storeName = (s: { fullName: string; businessName: string | null; sellerApplication: { businessName: string | null } | null } | null) =>
  s ? s.sellerApplication?.businessName || s.businessName || s.fullName : null;

const sellerSelect = {
  id: true,
  fullName: true,
  businessName: true,
  phoneNumber: true,
  sellerApplication: { select: { businessName: true, ownerName: true } },
} satisfies Prisma.UserSelect;

/** GET /admin/disputes/queue?tab=open|waiting|resolved&page= — the cases table and the three counts. */
export const caseQueue = async (tabRaw: unknown, pageRaw: unknown, limitRaw: unknown, now = new Date()) => {
  const tab: CaseTab = tabRaw === 'waiting' || tabRaw === 'resolved' ? tabRaw : 'open';
  const page = Math.max(1, Math.floor(Number(pageRaw) || 1));
  const limit = Math.min(50, Math.max(1, Math.floor(Number(limitRaw) || 10)));
  const where = tabWhere(tab, now);
  const inReview: Prisma.DisputeWhereInput = { status: { in: IN_REVIEW } };
  const [rows, total, open, waiting, resolved, overdue, dueSoon, oldest] = await Promise.all([
    prisma.dispute.findMany({
      where,
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            totalAmount: true,
            paymentStatus: true,
            payoutStatus: true,
            auction: { select: { gadget: { select: { title: true, images: true } } } },
            buyer: { select: { id: true, fullName: true } },
            seller: { select: sellerSelect },
          },
        },
        return: { select: { status: true } },
      },
      // Open cases: oldest first (closest to their due time). Resolved: newest first.
      orderBy: { createdAt: tab === 'resolved' ? 'desc' : 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.dispute.count({ where }),
    prisma.dispute.count({ where: tabWhere('open', now) }),
    prisma.dispute.count({ where: tabWhere('waiting', now) }),
    prisma.dispute.count({ where: tabWhere('resolved', now) }),
    // Against the 48-hour decision target, counted from when the case was opened.
    prisma.dispute.count({ where: { ...inReview, createdAt: { lt: overdueBefore('dispute', now) } } }),
    prisma.dispute.count({
      where: { ...inReview, createdAt: { gte: overdueBefore('dispute', now), lt: dueSoonBefore('dispute', now) } },
    }),
    prisma.dispute.findFirst({ where: inReview, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);

  return {
    data: rows.map(d => {
      const o = d.order;
      return {
        id: d.id,
        case_number: caseLabel(d.caseNumber),
        order_id: o?.id ?? null,
        order_number: o?.orderNumber ?? null,
        item: { title: o?.auction?.gadget?.title ?? 'Gadget', image: o?.auction?.gadget?.images?.[0] ?? null },
        seller: storeName(o?.seller ?? null),
        buyer: o?.buyer?.fullName ?? null,
        reason: PROBLEM_LABEL[d.disputeType] ?? 'Problem',
        description: d.description,
        opened_at: iso(d.createdAt),
        tab: caseTab(d, now),
        chip: caseChip({ ...d, returnStatus: d.return?.status ?? null }, now),
        held: o && o.paymentStatus === 'paid' && o.payoutStatus !== 'paid' ? num(o.totalAmount) : null,
        due_at: IN_REVIEW.includes(d.status ?? '') ? decisionDueAt(d.createdAt).toISOString() : null,
        /** In review: when a decision is due (48 hours after it was opened) and whether that's passed. */
        review: IN_REVIEW.includes(d.status ?? '') ? reviewTiming('dispute', d.createdAt, now) : null,
      };
    }),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    counts: { open, waiting, resolved },
    /** Cases in review (open and waiting on the seller) against the 48-hour decision target. */
    review_target: queueSummary('dispute', {
      waiting: open + waiting,
      overdue,
      due_soon: dueSoon,
      oldest_from: oldest?.createdAt ?? null,
    }),
  };
};

type Step = { key: string; label: string; sub: string | null; at: string | null; state: 'done' | 'current' | 'upcoming' };

/**
 * GET /admin/disputes/:id/desk — the case (same as GET /admin/disputes/:id) plus what the case page
 * shows around it. Admin only: real names, our fee, the payment reference, who on the team has it.
 */
export const caseDesk = async (disputeId: string, now = new Date()) => {
  if (!UUID.test(disputeId)) throw new CaseDeskError('Case not found', 404);
  const d = await prisma.dispute.findUnique({
    where: { id: disputeId },
    include: {
      order: {
        select: {
          id: true,
          orderNumber: true,
          sellerId: true,
          totalAmount: true,
          deliveryFee: true,
          platformFee: true,
          sellerPayout: true,
          paymentStatus: true,
          payoutStatus: true,
          payoutPaidAt: true,
          deliveryMethod: true,
          inspection: true,
          createdAt: true,
          auction: { select: { gadget: { select: { title: true, images: true, condition: true, specifications: true } } } },
          buyer: { select: { id: true, fullName: true, phoneNumber: true } },
          seller: { select: sellerSelect },
          events: { select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
        },
      },
      return: true,
      messages: { where: { authorRole: 'team' }, orderBy: { createdAt: 'asc' }, take: 1, select: { createdAt: true } },
    },
  });
  if (!d?.order) throw new CaseDeskError('Case not found', 404);
  const o = d.order;
  const sellerId = o.sellerId;

  const [team, owner, ratings, pastCases, paymentTx, methodLabel] = await Promise.all([
    getCaseForTeam(disputeId),
    d.ownerId ? prisma.user.findUnique({ where: { id: d.ownerId }, select: { id: true, fullName: true } }) : null,
    sellerId ? prisma.rating.aggregate({ where: { rateeId: sellerId }, _avg: { score: true }, _count: { _all: true } }) : null,
    sellerId ? prisma.dispute.count({ where: { id: { not: d.id }, order: { sellerId } } }) : 0,
    prisma.paymentTransaction.findFirst({
      where: { status: 'success', metadata: { path: ['order_id'], equals: o.id } },
      orderBy: { updatedAt: 'desc' },
      select: { gatewayReference: true },
    }),
    paymentMethodLabel(o.id, o.orderNumber),
  ]);

  const specs = (o.auction?.gadget?.specifications ?? {}) as { battery_health?: number; identifier_masked?: string };
  const inspection = o.inspection as { passed?: number; total?: number; at?: string; note?: string | null; photos?: unknown } | null;
  const event = (status: string) => o.events.find(e => e.kind === 'fulfillment' && e.status === status)?.createdAt ?? null;
  const paidAt = o.events.find(e => e.kind === 'payment' && e.status === 'paid')?.createdAt ?? null;
  const deliveredAt = event('delivered');
  const inReview = IN_REVIEW.includes(d.status ?? '');
  const store = storeName(o.seller);
  const r = d.return;
  const heldOnReport = !o.payoutPaidAt || (d.createdAt && o.payoutPaidAt > d.createdAt);

  const steps: Step[] = [];
  const add = (key: string, label: string, sub: string | null, at: Date | null | undefined) => {
    if (at) steps.push({ key, label, sub, at: at.toISOString(), state: 'done' });
  };
  const hoursAfterDelivery =
    deliveredAt && d.createdAt ? Math.max(0, Math.round((d.createdAt.getTime() - deliveredAt.getTime()) / 3_600_000)) : null;
  add(
    'reported',
    'Buyer reported a problem',
    hoursAfterDelivery !== null ? `${hoursAfterDelivery} hours after delivery` : PROBLEM_LABEL[d.disputeType] ?? null,
    d.createdAt
  );
  if (heldOnReport) add('held', 'Payout put on hold', `${naira(num(o.sellerPayout))} to ${store ?? 'the seller'}`, d.createdAt);
  add('seller_accepted', 'Seller accepted the return', 'The buyer gets a full refund', d.sellerAcceptedAt);
  add('seller_replied', 'Seller replied', team.seller?.position_label ?? null, d.sellerRepliedAt);
  add('team', 'Our team replied', null, d.messages[0]?.createdAt);
  add('decided', 'Decision', d.outcome === 'refund' ? 'Refund the buyer' : d.outcome === 'not_upheld' ? 'Released to the seller' : null, d.decidedAt);
  add('buyer_again', 'Buyer asked for a second review', null, d.secondReviewRequestedAt);
  add('seller_again', 'Seller asked for a second review', null, d.sellerSecondReviewRequestedAt);
  add('return_started', 'Buyer started the return', r ? `Code ${r.returnCode}` : null, r?.startedAt);
  add('return_received', 'Item back at the hub', null, r?.receivedAt);
  add('refunded', 'Buyer refunded', r?.refundDestination === 'card' ? 'To their card' : 'To their wallet', r?.refundedAt);
  add('back_to_seller', 'Back with the seller', null, r?.returnedToSellerAt);
  steps.sort((a, b) => new Date(a.at!).getTime() - new Date(b.at!).getTime());
  if (inReview) {
    steps.push({ key: 'decision', label: 'Decision', sub: owner ? `Waiting for ${owner.fullName}` : 'Waiting for our team', at: null, state: 'current' });
  }

  const due = decisionDueAt(d.createdAt);
  return {
    ...team,
    desk: {
      tab: caseTab(d, now),
      chip: caseChip({ ...d, returnStatus: r?.status ?? null }, now),
      reason: PROBLEM_LABEL[d.disputeType] ?? 'Problem',
      held: o.paymentStatus === 'paid' && o.payoutStatus !== 'paid' ? num(o.totalAmount) : null,
      due_at: inReview ? due.toISOString() : null,
      seller_reply_by: sellerReplyBy(d.createdAt).toISOString(),
      opened_at: iso(d.createdAt),
      owner: owner ? { id: owner.id, name: owner.fullName } : null,
      buyer: o.buyer ? { id: o.buyer.id, name: o.buyer.fullName, phone: o.buyer.phoneNumber } : null,
      seller: sellerId
        ? {
            id: sellerId,
            name: store,
            code: sellerCode(sellerId),
            owner_name: o.seller?.sellerApplication?.ownerName || o.seller?.fullName || null,
            rating: ratings?._count._all ? Math.round((ratings._avg.score ?? 0) * 10) / 10 : null,
            ratings: ratings?._count._all ?? 0,
            past_cases: pastCases,
          }
        : null,
      listing: {
        condition: CONDITION_GRADES.find(g => g.key === o.auction?.gadget?.condition)?.label ?? null,
        battery_health: typeof specs.battery_health === 'number' ? specs.battery_health : null,
        images: o.auction?.gadget?.images ?? [],
      },
      hub_check: inspection && typeof inspection.total === 'number'
        ? {
            passed: inspection.passed ?? 0,
            total: inspection.total,
            at: inspection.at ?? null,
            note: inspection.note ?? null,
            photos: Array.isArray(inspection.photos) ? (inspection.photos as unknown[]).filter((p): p is string => typeof p === 'string') : [],
          }
        : null,
      money: {
        buyer_paid: num(o.totalAmount),
        delivery_fee: num(o.deliveryFee),
        seller_would_get: num(o.sellerPayout),
        our_fee: num(o.platformFee),
        payout_status: o.payoutStatus,
        method: methodLabel,
        reference: paymentTx?.gatewayReference ?? null,
      },
      order: {
        id: o.id,
        order_number: o.orderNumber,
        bought_at: iso(paidAt ?? o.createdAt),
        title: o.auction?.gadget?.title ?? 'Gadget',
        delivery_method: o.deliveryMethod,
        delivered_at: iso(deliveredAt),
      },
      timeline: steps,
    },
  };
};

/** POST /admin/disputes/:id/take — this case is mine now (shown as Owner on the case page). */
export const takeCase = async (disputeId: string, adminId: string) => {
  if (!UUID.test(disputeId)) throw new CaseDeskError('Case not found', 404);
  const done = await prisma.dispute.updateMany({
    where: { id: disputeId, status: { in: IN_REVIEW } },
    data: { ownerId: adminId, updatedAt: new Date() },
  });
  if (!done.count) {
    const exists = await prisma.dispute.findUnique({ where: { id: disputeId }, select: { id: true } });
    throw new CaseDeskError(exists ? 'This case is already decided.' : 'Case not found', exists ? 409 : 404);
  }
  return caseDesk(disputeId);
};
