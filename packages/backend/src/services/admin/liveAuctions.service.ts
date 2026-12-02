/**
 * Admin Live auctions (/admin/live-auctions): the board (stats, tabs, table), the latest bids across
 * every auction, one auction with its bid history and fair-bidding checks. Read only: the one action
 * on these pages, Cancel, is the existing POST /admin/auctions/:id/cancel.
 *
 * Admins see who bid (names, usernames); buyer and seller endpoints keep their masking.
 * Auction times are compared with JS dates, the way placeBid and the auction job read them.
 */
import prisma from '../../config/prisma';
import { latestCancelRequest } from './auctionCancel.service';
import { query } from '../../config/database';
import { Prisma } from '../../generated/prisma';
import { CONDITION_GRADES } from '@gadget-bidding/shared';
import { sellerCode } from '../buyer/sellerSummary.service';
import { identifierMatches } from '../gadget/listing.service';
import { Page, Paged } from './paging';
import { ENDING_SOON_MS, auctionPhase, fairBiddingChecks, reserveState } from './liveAuctionChecks';
import { linkedBidders, sellerLinksFor } from '../risk/accountLinks';

const num = (v: Prisma.Decimal | number | null | undefined) => (v == null ? 0 : Number(v));
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class LiveAuctionError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

export type BoardTab = 'live' | 'ending' | 'scheduled' | 'ended';
export const BOARD_TABS: BoardTab[] = ['live', 'ending', 'scheduled', 'ended'];

const tabWhere = (tab: BoardTab, now: Date): Prisma.AuctionWhereInput => {
  switch (tab) {
    case 'live':
      return { status: { in: ['active', 'paused'] } };
    case 'ending':
      return { status: 'active', endTime: { lte: new Date(now.getTime() + ENDING_SOON_MS) } };
    case 'scheduled':
      return { status: 'scheduled' };
    default:
      return { status: { in: ['ended', 'cancelled'] } };
  }
};

const ORDER: Record<BoardTab, Prisma.AuctionOrderByWithRelationInput[]> = {
  live: [{ endTime: 'asc' }, { id: 'asc' }],
  ending: [{ endTime: 'asc' }, { id: 'asc' }],
  scheduled: [{ startTime: 'asc' }, { id: 'asc' }],
  ended: [{ endTime: 'desc' }, { id: 'desc' }],
};

const SELLER_SELECT = {
  id: true,
  fullName: true,
  businessName: true,
  sellerApplication: { select: { businessName: true } },
} as const;

type SellerRow = { id: string; fullName: string; businessName: string | null; sellerApplication: { businessName: string | null } | null };
const sellerName = (s: SellerRow) => s.sellerApplication?.businessName || s.businessName || s.fullName;
const sellerView = (s: SellerRow | null | undefined) =>
  s ? { id: s.id, name: sellerName(s), seller_code: sellerCode(s.id) } : null;

const firstImage = (images: string[] | null | undefined, specs: unknown) => {
  const photos = (specs as any)?.photos;
  const fromSlots = photos && typeof photos === 'object' ? Object.values(photos).find(v => typeof v === 'string' && v) : null;
  return (fromSlots as string | null) ?? images?.[0] ?? null;
};

/** Live now, bids in the last hour, ending within the hour, anti-snipe, and the tab counts. */
const boardStats = async (now: Date) => {
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const soon = new Date(now.getTime() + ENDING_SOON_MS);
  const [liveNow, sellers, bidsLastHour, endingSoon, antiSnipe, live, scheduled, ended] = await Promise.all([
    prisma.auction.count({ where: { status: 'active' } }),
    prisma.auction.groupBy({ by: ['sellerId'], where: { status: 'active' } }),
    prisma.bid.count({ where: { bidTime: { gte: hourAgo } } }),
    prisma.auction.count({ where: { status: 'active', endTime: { lte: soon } } }),
    prisma.auction.count({ where: { status: 'active', autoExtendEnabled: { not: false } } }),
    prisma.auction.count({ where: { status: { in: ['active', 'paused'] } } }),
    prisma.auction.count({ where: { status: 'scheduled' } }),
    prisma.auction.count({ where: { status: { in: ['ended', 'cancelled'] } } }),
  ]);
  return {
    stats: {
      live_now: liveNow,
      live_sellers: sellers.filter(s => s.sellerId).length,
      bids_last_hour: bidsLastHour,
      ending_within_hour: endingSoon,
      anti_snipe_on: antiSnipe,
      /** placeBid extends the clock but doesn't record it, so there's no count to show yet. */
      clock_extensions_today: null as number | null,
    },
    counts: { live, ending: endingSoon, scheduled, ended },
  };
};

export const board = async (tab: BoardTab, search: string, p: Page) => {
  const now = new Date();
  const where: Prisma.AuctionWhereInput = { ...tabWhere(tab, now) };
  const term = search.trim().slice(0, 100);
  if (term) {
    where.OR = [
      { gadget: { title: { contains: term, mode: 'insensitive' } } },
      { seller: { fullName: { contains: term, mode: 'insensitive' } } },
      { seller: { businessName: { contains: term, mode: 'insensitive' } } },
      { seller: { email: { contains: term, mode: 'insensitive' } } },
      { seller: { sellerApplication: { businessName: { contains: term, mode: 'insensitive' } } } },
    ];
  }
  const [rows, total, summary] = await Promise.all([
    prisma.auction.findMany({
      where,
      orderBy: ORDER[tab],
      skip: p.skip,
      take: p.limit,
      select: {
        id: true,
        status: true,
        startTime: true,
        endTime: true,
        startingPrice: true,
        currentPrice: true,
        reservePrice: true,
        totalBids: true,
        autoExtendEnabled: true,
        gadget: { select: { id: true, title: true, images: true, specifications: true } },
        seller: { select: SELLER_SELECT },
        winner: { select: { id: true, fullName: true } },
        order: { select: { id: true, orderNumber: true } },
      },
    }),
    prisma.auction.count({ where }),
    boardStats(now),
  ]);
  const items = rows.map(a => {
    const bids = a.totalBids ?? 0;
    return {
      id: a.id,
      status: a.status,
      phase: auctionPhase(a.status, a.endTime, now.getTime()),
      title: a.gadget?.title ?? 'Auction',
      gadget_id: a.gadget?.id ?? null,
      image: firstImage(a.gadget?.images, a.gadget?.specifications),
      seller: sellerView(a.seller),
      current_price: num(a.currentPrice),
      starting_price: num(a.startingPrice),
      bids,
      start_time: a.startTime.toISOString(),
      end_time: a.endTime.toISOString(),
      reserve: reserveState(a.reservePrice == null ? null : num(a.reservePrice), num(a.currentPrice), bids),
      anti_snipe: a.autoExtendEnabled !== false,
      winner: a.winner ? { id: a.winner.id, name: a.winner.fullName } : null,
      order: a.order ? { id: a.order.id, order_number: a.order.orderNumber } : null,
    };
  });
  return { items, total, ...summary };
};

/** The latest bids across every auction (admins see who). */
export const bidActivity = async (limit = 6) => {
  const rows = await prisma.bid.findMany({
    orderBy: [{ bidTime: 'desc' }, { id: 'desc' }],
    take: Math.min(Math.max(limit, 1), 20),
    select: {
      id: true,
      amount: true,
      bidTime: true,
      isAutoBid: true,
      bidder: { select: { id: true, fullName: true, username: true } },
      auction: { select: { id: true, gadget: { select: { title: true } } } },
    },
  });
  return rows.map(b => ({
    id: b.id,
    amount: num(b.amount),
    at: iso(b.bidTime),
    auto: b.isAutoBid === true,
    bidder: b.bidder ? { id: b.bidder.id, name: b.bidder.fullName, username: b.bidder.username } : null,
    auction: b.auction ? { id: b.auction.id, title: b.auction.gadget?.title ?? 'Auction' } : null,
  }));
};

/* ------------------------------------------------------------------ */
/* One auction                                                         */
/* ------------------------------------------------------------------ */

const conditionText = (condition: string | null | undefined, specs: any) => {
  const grade = CONDITION_GRADES.find(g => g.key === condition)?.label ?? (condition ? condition.replace(/_/g, ' ') : null);
  const battery = typeof specs?.battery_health === 'number' ? `battery ${specs.battery_health}%` : null;
  return [grade, battery].filter(Boolean).join(' · ') || null;
};

export const auctionDetail = async (auctionId: string, viewerId = '') => {
  if (!UUID.test(auctionId)) throw new LiveAuctionError('Auction not found', 404);
  const a = await prisma.auction.findUnique({
    where: { id: auctionId },
    select: {
      id: true,
      status: true,
      startTime: true,
      endTime: true,
      startingPrice: true,
      currentPrice: true,
      reservePrice: true,
      bidIncrement: true,
      buyNowPrice: true,
      totalBids: true,
      viewCount: true,
      autoExtendEnabled: true,
      autoExtendMinutes: true,
      endReason: true,
      createdAt: true,
      sellerId: true,
      gadgetId: true,
      seller: { select: SELLER_SELECT },
      winner: { select: { id: true, fullName: true } },
      order: { select: { id: true, orderNumber: true } },
      _count: { select: { watchers: true } },
    },
  });
  if (!a) throw new LiveAuctionError('Auction not found', 404);

  const gadget = a.gadgetId
    ? await prisma.gadget.findUnique({ where: { id: a.gadgetId }, omit: { deviceIdentifierHash: false } })
    : null;
  const sellerId = a.sellerId ?? gadget?.sellerId ?? null;
  const specs = (gadget?.specifications ?? {}) as Record<string, any>;

  const bidderRows = await prisma.bid.findMany({
    where: { auctionId },
    distinct: ['bidderId'],
    select: { bidder: { select: { id: true, fullName: true, createdAt: true } } },
  });
  const bidders = bidderRows.map(r => r.bidder).filter((b): b is NonNullable<typeof b> => !!b);
  const bidderIds = bidders.map(b => b.id);

  const [sellerLinks, approved, repeatRows, dup] = await Promise.all([
    // Phones (app use + 2-step) and saved cards the seller shares with a bidder (accountLinks.ts).
    sellerId ? sellerLinksFor(sellerId, bidderIds) : Promise.resolve(null),
    gadget
      ? query<{ by: string | null; at: Date }>(
          `SELECT u.full_name AS by, r.decided_at::timestamptz AS at
           FROM listing_reviews r LEFT JOIN users u ON u.id = r.reviewer_id
           WHERE r.gadget_id = $1 AND r.decision = 'approved'
           ORDER BY r.decided_at DESC LIMIT 1`,
          [gadget.id]
        )
      : Promise.resolve([]),
    sellerId && bidderIds.length
      ? query<{ bidder_id: string; n: number }>(
          `SELECT b.bidder_id, count(DISTINCT b.auction_id)::int AS n
           FROM bids b
           JOIN auctions oa ON oa.id = b.auction_id
           LEFT JOIN gadgets og ON og.id = oa.gadget_id
           WHERE COALESCE(oa.seller_id, og.seller_id) = $1 AND oa.id <> $2
             AND b.bidder_id = ANY($3::uuid[])
             AND b.bid_time >= NOW() - INTERVAL '90 days'
           GROUP BY b.bidder_id`,
          [sellerId, auctionId, bidderIds]
        )
      : Promise.resolve([]),
    gadget?.deviceIdentifierHash
      ? identifierMatches(gadget.id, gadget.deviceIdentifierHash, gadget.sellerId)
      : Promise.resolve(null),
  ]);
  const sharedIds = sellerLinks?.sameDevice ?? new Set<string>();
  const sameCardIds = sellerLinks?.sameCard ?? new Set<string>();
  // Bidders who look like one person between them (a shill ring): flagged for a look, not proof.
  const linked = await linkedBidders(bidderIds);
  const repeat = new Map(repeatRows.map(r => [r.bidder_id, r.n]));

  const bids = a.totalBids ?? 0;
  const reserve = a.reservePrice == null ? null : num(a.reservePrice);
  const now = Date.now();
  return {
    id: a.id,
    status: a.status,
    phase: auctionPhase(a.status, a.endTime, now),
    title: gadget?.title ?? 'Auction',
    image: firstImage(gadget?.images, specs),
    gadget_id: gadget?.id ?? null,
    started_at: a.startTime.toISOString(),
    end_time: a.endTime.toISOString(),
    end_reason: a.endReason,
    seller: sellerView(a.seller),
    stats: {
      highest_bid: bids > 0 ? num(a.currentPrice) : null,
      bids,
      bidders: bidders.length,
      watching: a._count.watchers,
      views: a.viewCount,
    },
    starting_price: num(a.startingPrice),
    current_price: num(a.currentPrice),
    reserve_price: reserve,
    reserve: reserveState(reserve, num(a.currentPrice), bids),
    bid_step: a.bidIncrement == null ? null : num(a.bidIncrement),
    buy_now_price: a.buyNowPrice == null ? null : num(a.buyNowPrice),
    anti_snipe: { on: a.autoExtendEnabled !== false, minutes: a.autoExtendMinutes ?? 5 },
    condition: conditionText(gadget?.condition, specs),
    identifier_check: !gadget?.deviceIdentifierHash
      ? null
      : dup?.duplicate
        ? { tone: 'problem' as const, result: 'On another listing or a recent sale' }
        : { tone: 'ok' as const, result: 'Not on another listing' },
    approved_by: approved[0] ? { name: approved[0].by, at: iso(approved[0].at) } : null,
    winner: a.winner ? { id: a.winner.id, name: a.winner.fullName } : null,
    order: a.order ? { id: a.order.id, order_number: a.order.orderNumber } : null,
    fair_checks: fairBiddingChecks({
      bidders: bidders.map(b => ({
        id: b.id,
        name: b.fullName,
        created_at: b.createdAt,
        shares_seller_device: sharedIds.has(b.id),
        shares_seller_card: sameCardIds.has(b.id),
        linked_bidders: linked.get(b.id)?.size ?? 0,
        other_seller_auctions: repeat.get(b.id) ?? 0,
      })),
      seller_has_device: sellerLinks?.sellerHasDevice ?? false,
      seller_has_card: sellerLinks?.sellerHasCard ?? false,
      now,
    }),
    /** Admin Cancel (auctionCancel.service): before it ends; with bids a second admin approves. */
    can_cancel: ['scheduled', 'active', 'paused'].includes(a.status ?? ''),
    cancel_needs_approval: bids > 0,
    /** Pause / Add 1 hour / End now while live; Resume when our team paused it (not the seller's pause). */
    can_change: a.status === 'active',
    can_resume: a.status === 'paused' && (await canResume(auctionId, a.sellerId)),
    /** The latest cancel request (a pending one shows Approve / Decline to other admins). */
    cancel_request: await latestCancelRequest(auctionId, viewerId),
  };
};

/** Paused by our team (an approved Pause), and the seller isn't paused (then restore the seller). */
const canResume = async (auctionId: string, sellerId: string | null) => {
  const [pause, sellerPaused] = await Promise.all([
    prisma.auctionCancelRequest.findFirst({ where: { auctionId, action: 'pause', status: 'approved' }, select: { id: true } }),
    sellerId ? prisma.accountRestriction.count({ where: { userId: sellerId, kind: 'pause_listings', status: 'active' } }) : 0,
  ]);
  return !!pause && !sellerPaused;
};

/** Bid history, newest first: who bid (admins only), how much, auto-bid or by hand, when. */
export const auctionBids = async (auctionId: string, p: Page): Promise<Paged<unknown>> => {
  if (!UUID.test(auctionId)) throw new LiveAuctionError('Auction not found', 404);
  const where = { auctionId };
  const [rows, total] = await Promise.all([
    prisma.bid.findMany({
      where,
      orderBy: [{ bidTime: 'desc' }, { amount: 'desc' }],
      skip: p.skip,
      take: p.limit,
      select: {
        id: true,
        amount: true,
        bidTime: true,
        isAutoBid: true,
        status: true,
        bidder: { select: { id: true, fullName: true, username: true, email: true } },
      },
    }),
    prisma.bid.count({ where }),
  ]);
  return {
    items: rows.map(b => ({
      id: b.id,
      amount: num(b.amount),
      at: iso(b.bidTime),
      auto: b.isAutoBid === true,
      status: b.status,
      bidder: b.bidder
        ? { id: b.bidder.id, name: b.bidder.fullName, username: b.bidder.username, email: b.bidder.email }
        : null,
    })),
    total,
  };
};
