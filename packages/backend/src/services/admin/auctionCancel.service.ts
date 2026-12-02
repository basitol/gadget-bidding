import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import logger from '../../utils/logger';
import * as auctionService from '../auction/auction.service';
import * as notificationService from '../notification/notification.service';
import * as socketService from '../socket/socket.service';
import { CANCEL_STRIKE_DAYS, pauseSellerForCancel, strikeNeedsSecondAdmin } from './people.service';

/**
 * Admin Cancel on an auction (owner's rule, 2026-12-02).
 * - A reason is required and goes in the audit log; every cancel is recorded in
 *   `auction_cancel_requests`.
 * - With bids, a second admin approves first. So does a seller strike that would pause a seller
 *   with other live auctions or money in escrow (same rule as pausing by hand).
 * - Cancelling releases every bidder's ₦1,000 commitment in the same locked transaction
 *   (auctionService.cancelAuction); bidders and the seller are told.
 * - Seller's fault: their listings are paused for CANCEL_STRIKE_DAYS (the existing pause).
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
  status: r.status as 'pending' | 'approved' | 'declined' | 'withdrawn',
  reason: r.reason,
  reason_label: CANCEL_REASONS[r.reason as CancelReason]?.label ?? r.reason,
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
  if (!r) throw new AuctionCancelError('There’s no cancel waiting for approval.', 404);
  if (r.requestedBy === adminId) throw new AuctionCancelError('Another admin has to approve your request.', 403);

  // Claim it, so two approvals can't both run.
  const claimed = await prisma.auctionCancelRequest.updateMany({
    where: { id: r.id, status: 'pending' },
    data: { status: 'approved', decidedBy: adminId, decidedAt: new Date() },
  });
  if (!claimed.count) throw new AuctionCancelError('Someone already decided this. Refresh the page.', 409);
  try {
    await carryOut(r, adminId);
  } catch (e) {
    await prisma.auctionCancelRequest.update({
      where: { id: r.id },
      data: { status: 'pending', decidedBy: null, decidedAt: null },
    });
    throw e;
  }
  const done = await prisma.auctionCancelRequest.findUniqueOrThrow({ where: { id: r.id }, include: requestInclude });
  return { status: 'cancelled' as const, request: cancelRequestView(done, adminId) };
};

/** POST /admin/auctions/:id/cancel-request/decline — another admin declines, or the requester withdraws. */
export const declineCancel = async (adminId: string, auctionId: string) => {
  const r = await prisma.auctionCancelRequest.findFirst({ where: { auctionId, status: 'pending' } });
  if (!r) throw new AuctionCancelError('There’s no cancel waiting for approval.', 404);
  const status = r.requestedBy === adminId ? 'withdrawn' : 'declined';
  const changed = await prisma.auctionCancelRequest.updateMany({
    where: { id: r.id, status: 'pending' },
    data: { status, decidedBy: adminId, decidedAt: new Date() },
  });
  if (!changed.count) throw new AuctionCancelError('Someone already decided this. Refresh the page.', 409);
  await audit(adminId, status === 'withdrawn' ? 'auction_cancel_withdrawn' : 'auction_cancel_declined', auctionId, { request_id: r.id });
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
