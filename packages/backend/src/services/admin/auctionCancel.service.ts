import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import logger from '../../utils/logger';
import * as auctionService from '../auction/auction.service';
import * as notificationService from '../notification/notification.service';
import * as socketService from '../socket/socket.service';
import { CANCEL_STRIKE_DAYS, pauseSellerForCancel, strikeNeedsSecondAdmin } from './people.service';
import { lockAuction } from '../bidding/bidding.service';

/**
 * Admin Cancel on an auction (owner's rule, 2026-12-02).
 * - A reason is required and goes in the audit log; every cancel is recorded in
 *   `auction_cancel_requests`.
 * - With bids, a second admin approves first. So does a seller strike that would pause a seller
 *   with other live auctions or money in escrow (same rule as pausing by hand).
 * - Cancelling releases every bidder's ₦1,000 commitment in the same locked transaction
 *   (auctionService.cancelAuction); bidders and the seller are told.
 * - Seller's fault: their listings are paused for CANCEL_STRIKE_DAYS (the existing pause).
 * Pause, Add 1 hour and End now work the same way (reason, audit, a second admin with bids, each
 * under the auction lock); Resume is one admin. End now moves the end time to now and the auction
 * job ends it (winner's order, messages) within its next tick.
 */

export const CANCEL_REASONS = {
  fake_listing: {
    label: 'Fake or stolen item',
    seller: "We think the item isn't genuine, or isn't yours to sell.",
    strike: 'misleading',
  },
  wrong_listing: {
    label: 'Listing is wrong (model or a hidden fault)',
    seller: "The listing doesn't match the item (model, condition or a fault).",
    strike: 'misleading',
  },
  seller_cant_sell: {
    label: "Seller can't sell it any more",
    seller: "You can't sell this item any more.",
    strike: 'other',
  },
  other: {
    label: 'Something else',
    seller: 'Reply to our message if you want to know more.',
    strike: 'other',
  },
} as const;
export type CancelReason = keyof typeof CANCEL_REASONS;

/** Reasons for Pause, Add 1 hour and End now. */
export const ACTION_REASONS = {
  checking_listing: { label: 'Checking the listing or the seller' },
  technical_problem: { label: 'A technical problem affected bidding' },
  seller_request: { label: 'The seller asked' },
  other: { label: 'Something else' },
} as const;
export type ActionReason = keyof typeof ACTION_REASONS;
export type AuctionAction = 'cancel' | 'pause' | 'resume' | 'add_hour' | 'end_now';
const ACTIONS_WITH_REQUEST: AuctionAction[] = ['pause', 'add_hour', 'end_now'];

/** "wants to {verb} this auction" */
const VERB: Record<AuctionAction, string> = {
  cancel: 'cancel',
  pause: 'pause',
  resume: 'resume',
  add_hour: 'add an hour to',
  end_now: 'end',
};
/** A resumed auction gets at least this long, so bidders can come back to it. */
const RESUME_MIN_MS = 15 * 60_000;

const reasonLabel = (action: string, reason: string) =>
  action === 'cancel'
    ? CANCEL_REASONS[reason as CancelReason]?.label ?? reason
    : ACTION_REASONS[reason as ActionReason]?.label ?? reason;

export class AuctionCancelError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'AuctionCancelError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANCELLABLE = ['active', 'scheduled', 'paused'];

const audit = (adminId: string | null, action: string, auctionId: string, changes: Record<string, unknown>) =>
  prisma.auditLog
    .create({
      data: { userId: adminId, action, resourceType: 'auction', resourceId: auctionId, changes: changes as Prisma.InputJsonValue },
    })
    .catch(err => logger.error('Auction cancel audit failed:', err));

const requestInclude = {
  requester: { select: { id: true, fullName: true } },
  decider: { select: { id: true, fullName: true } },
} as const;
type RequestRow = Prisma.AuctionCancelRequestGetPayload<{ include: typeof requestInclude }>;

export const cancelRequestView = (r: RequestRow, viewerId: string) => ({
  id: r.id,
  action: r.action as AuctionAction,
  status: r.status as 'pending' | 'approved' | 'declined' | 'withdrawn',
  reason: r.reason,
  reason_label: reasonLabel(r.action, r.reason),
  note: r.note,
  seller_fault: r.sellerFault,
  bids_at_request: r.bidsAtRequest,
  requested_by: r.requester ? { id: r.requester.id, name: r.requester.fullName } : null,
  decided_by: r.decider ? { id: r.decider.id, name: r.decider.fullName } : null,
  created_at: r.createdAt.toISOString(),
  decided_at: r.decidedAt?.toISOString() ?? null,
  /** The viewer asked for it (so they can withdraw it, not approve it). */
  mine: r.requestedBy === viewerId,
});

/** The auction's latest cancel request (pending first), for the auction page. */
export const latestCancelRequest = async (auctionId: string, viewerId: string) => {
  const r = await prisma.auctionCancelRequest.findFirst({
    where: { auctionId },
    orderBy: [{ createdAt: 'desc' }],
    include: requestInclude,
  });
  return r ? cancelRequestView(r, viewerId) : null;
};

const readBody = (body: { reason?: unknown; note?: unknown; seller_fault?: unknown }) => {
  const reason = String(body.reason ?? '') as CancelReason;
  if (!(reason in CANCEL_REASONS)) throw new AuctionCancelError('Pick why you’re cancelling it.');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
  if (reason === 'other' && note.length < 10) {
    throw new AuctionCancelError('Say what happened in the note (at least 10 characters).');
  }
  return { reason, note: note || null, sellerFault: body.seller_fault === true };
};

/**
 * POST /admin/auctions/:id/cancel { reason, note?, seller_fault? }
 * Cancels now, or (with bids, or a strike that needs it) waits for a second admin.
 */
export const requestCancel = async (
  adminId: string,
  auctionId: string,
  body: { reason?: unknown; note?: unknown; seller_fault?: unknown }
) => {
  if (!UUID_RE.test(auctionId)) throw new AuctionCancelError('Auction not found', 404);
  const input = readBody(body);
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    select: { id: true, status: true, sellerId: true, gadget: { select: { sellerId: true } } },
  });
  if (!auction) throw new AuctionCancelError('Auction not found', 404);
  if (!CANCELLABLE.includes(auction.status ?? '')) {
    throw new AuctionCancelError(`This auction has ${auction.status === 'ended' ? 'ended' : 'already been cancelled'}.`, 409);
  }
  const pending = await prisma.auctionCancelRequest.findFirst({ where: { auctionId, status: 'pending' } });
  if (pending) throw new AuctionCancelError('A cancel is already waiting for a second admin.', 409);

  const sellerId = auction.sellerId ?? auction.gadget?.sellerId ?? null;
  const bids = await prisma.bid.count({ where: { auctionId } });
  const strikeNeedsSecond = input.sellerFault && sellerId ? await strikeNeedsSecondAdmin(sellerId, auctionId) : false;
  const needsSecond = bids > 0 || strikeNeedsSecond;

  if (needsSecond) {
    const others = await prisma.user.count({
      where: { role: 'admin', isActive: true, deletedAt: null, id: { not: adminId } },
    });
    if (!others) {
      throw new AuctionCancelError(
        bids > 0
          ? 'This auction has bids, so a second admin has to approve the cancel. There’s no other admin yet.'
          : 'Pausing this seller needs a second admin (they have other live auctions or money in escrow). There’s no other admin yet.',
        409
      );
    }
    let r: RequestRow;
    try {
      r = await prisma.auctionCancelRequest.create({
        data: {
          auctionId,
          requestedBy: adminId,
          reason: input.reason,
          note: input.note,
          sellerFault: input.sellerFault,
          status: 'pending',
          bidsAtRequest: bids,
        },
        include: requestInclude,
      });
    } catch (e) {
      // Two admins at once: the partial unique index keeps one.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AuctionCancelError('A cancel is already waiting for a second admin.', 409);
      }
      throw e;
    }
    await audit(adminId, 'auction_cancel_requested', auctionId, { reason: input.reason, note: input.note, seller_fault: input.sellerFault, bids });
    notificationService
      .notifyAdmins(
        'system',
        'Auction cancel waiting for approval',
        `${r.requester?.fullName ?? 'An admin'} wants to cancel an auction with ${bids} bid${bids === 1 ? '' : 's'} (${CANCEL_REASONS[input.reason].label}). Another admin has to approve it.`,
        { auctionId, route: `/auctions/${auctionId}` }
      )
      .catch(err => logger.error('Cancel request alert failed:', err));
    return { status: 'pending' as const, request: cancelRequestView(r, adminId) };
  }

  const r = await prisma.auctionCancelRequest.create({
    data: {
      auctionId,
      requestedBy: adminId,
      decidedBy: adminId,
      reason: input.reason,
      note: input.note,
      sellerFault: input.sellerFault,
      status: 'approved',
      bidsAtRequest: bids,
      decidedAt: new Date(),
    },
    include: requestInclude,
  });
  try {
    await carryOut(r, adminId);
  } catch (e) {
    await prisma.auctionCancelRequest.delete({ where: { id: r.id } }).catch(() => {});
    throw e;
  }
  return { status: 'cancelled' as const, request: cancelRequestView(r, adminId) };
};

/** POST /admin/auctions/:id/cancel-request/approve — another admin approves; the auction is cancelled. */
export const approveCancel = async (adminId: string, auctionId: string) => {
  const r = await prisma.auctionCancelRequest.findFirst({ where: { auctionId, status: 'pending' }, include: requestInclude });
  if (!r) throw new AuctionCancelError('There’s nothing waiting for approval.', 404);
  if (r.requestedBy === adminId) throw new AuctionCancelError('Another admin has to approve your request.', 403);

  // Claim it, so two approvals can't both run.
  const claimed = await prisma.auctionCancelRequest.updateMany({
    where: { id: r.id, status: 'pending' },
    data: { status: 'approved', decidedBy: adminId, decidedAt: new Date() },
  });
  if (!claimed.count) throw new AuctionCancelError('Someone already decided this. Refresh the page.', 409);
  try {
    if (r.action === 'cancel') await carryOut(r, adminId);
    else await carryOutAction(r, adminId);
  } catch (e) {
    await prisma.auctionCancelRequest.update({
      where: { id: r.id },
      data: { status: 'pending', decidedBy: null, decidedAt: null },
    });
    throw e;
  }
  const done = await prisma.auctionCancelRequest.findUniqueOrThrow({ where: { id: r.id }, include: requestInclude });
  return { status: r.action === 'cancel' ? ('cancelled' as const) : ('done' as const), request: cancelRequestView(done, adminId) };
};

/** POST /admin/auctions/:id/cancel-request/decline — another admin declines, or the requester withdraws. */
export const declineCancel = async (adminId: string, auctionId: string) => {
  const r = await prisma.auctionCancelRequest.findFirst({ where: { auctionId, status: 'pending' } });
  if (!r) throw new AuctionCancelError('There’s nothing waiting for approval.', 404);
  const status = r.requestedBy === adminId ? 'withdrawn' : 'declined';
  const changed = await prisma.auctionCancelRequest.updateMany({
    where: { id: r.id, status: 'pending' },
    data: { status, decidedBy: adminId, decidedAt: new Date() },
  });
  if (!changed.count) throw new AuctionCancelError('Someone already decided this. Refresh the page.', 409);
  await audit(adminId, `auction_${r.action}_${status}`, auctionId, { request_id: r.id });
  const done = await prisma.auctionCancelRequest.findUniqueOrThrow({ where: { id: r.id }, include: requestInclude });
  return { status, request: cancelRequestView(done, adminId) };
};

/** Cancels it (locked, holds released), tells bidders and the seller, and applies the strike. */
const carryOut = async (r: RequestRow, approverId: string) => {
  let done: auctionService.CancelledAuction;
  try {
    done = await auctionService.cancelAuction(r.auctionId, approverId, { asAdmin: true, force: true });
  } catch (e: any) {
    throw new AuctionCancelError(e?.message?.startsWith('Cannot cancel') ? 'This auction has already ended or been cancelled.' : e?.message || 'Couldn’t cancel it', 409);
  }
  const reason = CANCEL_REASONS[r.reason as CancelReason] ?? CANCEL_REASONS.other;
  const title = done.title ?? 'An auction you bid on';

  socketService.broadcastAuctionEnded(r.auctionId);
  for (const bidderId of done.bidderIds) {
    notificationService
      .createNotification(
        bidderId,
        'system',
        'Auction cancelled',
        `${title} was cancelled by our team. Your ₦1,000 commitment has been released, and nobody is charged.`,
        { auction_id: r.auctionId }
      )
      .catch(() => {});
  }

  let paused = false;
  if (r.sellerFault && done.sellerId) {
    const res = await pauseSellerForCancel(
      done.sellerId,
      { requestedBy: r.requestedBy, approvedBy: approverId },
      reason.strike,
      `Auction cancelled by our team: ${reason.label}.${r.note ? ` ${r.note}` : ''}`
    ).catch(err => {
      logger.error(`Seller strike after cancelling ${r.auctionId} failed:`, err);
      return { paused: false };
    });
    paused = res.paused;
  }
  if (done.sellerId) {
    notificationService
      .createNotification(
        done.sellerId,
        'system',
        'Your auction was cancelled',
        `Our team cancelled ${done.title ?? 'your auction'}. ${reason.seller}${
          paused ? ` Your listings are paused for ${CANCEL_STRIKE_DAYS} days.` : ''
        }`,
        { auction_id: r.auctionId }
      )
      .catch(() => {});
  }

  await audit(approverId, 'auction_cancel', r.auctionId, {
    request_id: r.id,
    reason: r.reason,
    note: r.note,
    requested_by: r.requestedBy,
    bids: done.bids,
    holds_released_for: done.bidderIds.length,
    seller_fault: r.sellerFault,
    seller_paused: paused,
  });
};

/* ---------------- Pause, Add 1 hour, End now, Resume ---------------- */

const readActionBody = (body: { reason?: unknown; note?: unknown }) => {
  const reason = String(body.reason ?? '') as ActionReason;
  if (!(reason in ACTION_REASONS)) throw new AuctionCancelError('Pick why.');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
  if (reason === 'other' && note.length < 10) {
    throw new AuctionCancelError('Say what happened in the note (at least 10 characters).');
  }
  return { reason, note: note || null };
};

/**
 * POST /admin/auctions/:id/action { action: pause | add_hour | end_now, reason, note? }
 * Done now, or (the auction has bids) waits for a second admin.
 */
export const requestAction = async (
  adminId: string,
  auctionId: string,
  body: { action?: unknown; reason?: unknown; note?: unknown }
) => {
  if (!UUID_RE.test(auctionId)) throw new AuctionCancelError('Auction not found', 404);
  const action = String(body.action ?? '') as AuctionAction;
  if (!ACTIONS_WITH_REQUEST.includes(action)) throw new AuctionCancelError('Pick pause, add 1 hour or end now.');
  const input = readActionBody(body);
  const auction = await prisma.auction.findUnique({ where: { id: auctionId }, select: { status: true } });
  if (!auction) throw new AuctionCancelError('Auction not found', 404);
  if (auction.status !== 'active') throw new AuctionCancelError('Only a live auction can be changed like this.', 409);
  if (await prisma.auctionCancelRequest.findFirst({ where: { auctionId, status: 'pending' } })) {
    throw new AuctionCancelError('Another change is already waiting for a second admin.', 409);
  }
  const bids = await prisma.bid.count({ where: { auctionId } });

  if (bids > 0) {
    const others = await prisma.user.count({ where: { role: 'admin', isActive: true, deletedAt: null, id: { not: adminId } } });
    if (!others) {
      throw new AuctionCancelError('This auction has bids, so a second admin has to approve it. There’s no other admin yet.', 409);
    }
    let r: RequestRow;
    try {
      r = await prisma.auctionCancelRequest.create({
        data: { auctionId, action, requestedBy: adminId, reason: input.reason, note: input.note, status: 'pending', bidsAtRequest: bids },
        include: requestInclude,
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new AuctionCancelError('Another change is already waiting for a second admin.', 409);
      }
      throw e;
    }
    await audit(adminId, `auction_${action}_requested`, auctionId, { reason: input.reason, note: input.note, bids });
    notificationService
      .notifyAdmins(
        'system',
        'Auction change waiting for approval',
        `${r.requester?.fullName ?? 'An admin'} wants to ${VERB[action]} an auction with ${bids} bid${bids === 1 ? '' : 's'} (${reasonLabel(action, input.reason)}). Another admin has to approve it.`,
        { auctionId, route: `/auctions/${auctionId}` }
      )
      .catch(err => logger.error('Auction action request alert failed:', err));
    return { status: 'pending' as const, request: cancelRequestView(r, adminId) };
  }

  const r = await prisma.auctionCancelRequest.create({
    data: {
      auctionId,
      action,
      requestedBy: adminId,
      decidedBy: adminId,
      reason: input.reason,
      note: input.note,
      status: 'approved',
      bidsAtRequest: 0,
      decidedAt: new Date(),
    },
    include: requestInclude,
  });
  try {
    await carryOutAction(r, adminId);
  } catch (e) {
    await prisma.auctionCancelRequest.delete({ where: { id: r.id } }).catch(() => {});
    throw e;
  }
  const done = await prisma.auctionCancelRequest.findUniqueOrThrow({ where: { id: r.id }, include: requestInclude });
  return { status: 'done' as const, request: cancelRequestView(done, adminId) };
};

const biddersOf = async (auctionId: string) =>
  (
    await prisma.bid.findMany({
      where: { auctionId, bidderId: { not: null } },
      select: { bidderId: true },
      distinct: ['bidderId'],
    })
  )
    .map(b => b.bidderId!)
    .filter(Boolean);

const tellBidders = async (auctionId: string, title: string, message: string) => {
  for (const id of await biddersOf(auctionId)) {
    notificationService.createNotification(id, 'system', title, message, { auction_id: auctionId }).catch(() => {});
  }
};

/** Pause / Add 1 hour / End now, under the auction lock (the same one bids take). */
const carryOutAction = async (r: RequestRow, approverId: string) => {
  const now = new Date();
  const res = await prisma.$transaction(async tx => {
    await lockAuction(tx, r.auctionId);
    const a = await tx.auction.findUniqueOrThrow({
      where: { id: r.auctionId },
      select: { status: true, endTime: true, startTime: true, gadget: { select: { title: true } } },
    });
    if (a.status !== 'active') throw new AuctionCancelError('This auction isn’t live any more.', 409);
    const title = a.gadget?.title ?? 'An auction you bid on';
    if (r.action === 'pause') {
      const remaining = Math.max(0, a.endTime.getTime() - now.getTime());
      await tx.auction.update({ where: { id: r.auctionId }, data: { status: 'paused', updatedAt: now } });
      await tx.auctionCancelRequest.update({
        where: { id: r.id },
        data: { meta: { remaining_ms: remaining } as Prisma.InputJsonValue },
      });
      return { title, remaining };
    }
    if (r.action === 'add_hour') {
      const end = new Date(a.endTime.getTime() + 60 * 60_000);
      await tx.auction.update({ where: { id: r.auctionId }, data: { endTime: end, updatedAt: now } });
      return { title, end };
    }
    // End now: the job ends it on its next tick (order for the winner, messages), like any auction.
    const end = new Date(Math.max(now.getTime(), a.startTime.getTime() + 1000));
    await tx.auction.update({ where: { id: r.auctionId }, data: { endTime: end, updatedAt: now } });
    return { title, end };
  });

  if (r.action === 'pause') {
    void tellBidders(
      r.auctionId,
      'Auction paused',
      `Bidding on ${res.title} is paused while our team checks it. Your bid stays, and the auction keeps the time it had left.`
    );
  } else if (r.action === 'add_hour' && 'end' in res && res.end) {
    socketService.broadcastAuctionExtended(r.auctionId, res.end, 60);
    void tellBidders(r.auctionId, 'An hour was added', `Our team added an hour to ${res.title}.`);
  }
  await audit(approverId, `auction_${r.action}`, r.auctionId, {
    request_id: r.id,
    reason: r.reason,
    note: r.note,
    requested_by: r.requestedBy,
    ...('remaining' in res ? { remaining_ms: res.remaining } : {}),
  });
};

/**
 * POST /admin/auctions/:id/resume — one admin. Gives back the time it had left when our team paused
 * it (at least 15 minutes). Not for auctions paused because the seller is paused (restore the seller).
 */
export const resumeAuction = async (adminId: string, auctionId: string) => {
  if (!UUID_RE.test(auctionId)) throw new AuctionCancelError('Auction not found', 404);
  const pausedBy = await prisma.auctionCancelRequest.findFirst({
    where: { auctionId, action: 'pause', status: 'approved' },
    orderBy: { decidedAt: 'desc' },
  });
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    select: { status: true, sellerId: true, gadget: { select: { sellerId: true } } },
  });
  if (!auction) throw new AuctionCancelError('Auction not found', 404);
  if (auction.status !== 'paused') throw new AuctionCancelError('This auction isn’t paused.', 409);
  const sellerId = auction.sellerId ?? auction.gadget?.sellerId;
  const sellerPaused = sellerId
    ? await prisma.accountRestriction.count({ where: { userId: sellerId, kind: 'pause_listings', status: 'active' } })
    : 0;
  if (sellerPaused || !pausedBy) {
    throw new AuctionCancelError('It’s paused because the seller’s listings are paused. Restore the seller on their page instead.', 409);
  }
  const remaining = Number((pausedBy.meta as { remaining_ms?: number } | null)?.remaining_ms ?? 0);
  const end = new Date(Date.now() + Math.max(remaining, RESUME_MIN_MS));
  const title = await prisma.$transaction(async tx => {
    await lockAuction(tx, auctionId);
    const a = await tx.auction.findUniqueOrThrow({ where: { id: auctionId }, select: { status: true, gadget: { select: { title: true } } } });
    if (a.status !== 'paused') throw new AuctionCancelError('This auction isn’t paused.', 409);
    await tx.auction.update({ where: { id: auctionId }, data: { status: 'active', endTime: end, updatedAt: new Date() } });
    return a.gadget?.title ?? 'The auction';
  });
  const r = await prisma.auctionCancelRequest.create({
    data: {
      auctionId,
      action: 'resume',
      requestedBy: adminId,
      decidedBy: adminId,
      reason: 'other',
      note: null,
      status: 'approved',
      decidedAt: new Date(),
      meta: { ends_at: end.toISOString() } as Prisma.InputJsonValue,
    },
    include: requestInclude,
  });
  socketService.broadcastAuctionExtended(auctionId, end, Math.round(Math.max(remaining, RESUME_MIN_MS) / 60_000));
  void tellBidders(auctionId, 'Bidding is back on', `${title} is open for bids again.`);
  await audit(adminId, 'auction_resume', auctionId, { ends_at: end.toISOString() });
  return { status: 'done' as const, request: cancelRequestView(r, adminId) };
};
