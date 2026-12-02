import prisma from '../../config/prisma';
import type { Prisma } from '../../generated/prisma';
import {
  BID_COMMITMENT_AMOUNT,
  Bid,
  BidStatus,
  BidWithBidder,
  PlaceBidRequest,
} from '@gadget-bidding/shared';
import * as walletService from '../wallet/wallet.service';
import logger from '../../utils/logger';
import { bidderLabel } from '../../utils/bidderLabel';
import { assertBiddingOpen } from '../app/appConfig.service';

// Helper to convert Prisma Decimal to number
const toNumber = (value: any): number => {
  if (!value) return 0;
  return parseFloat(value.toString());
};

// Helper to transform Prisma bid to shared Bid type
const transformBid = (bid: any): Bid => ({
  id: bid.id,
  auction_id: bid.auctionId,
  bidder_id: bid.bidderId,
  amount: toNumber(bid.amount),
  bid_time: bid.bidTime?.toISOString(),
  is_winning: bid.isWinning || false,
  is_auto_bid: bid.isAutoBid || false,
  status: bid.status as BidStatus,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The auction as placeBid, buyNow and endAuction read it, under its row lock. */
export type LockedAuction = {
  id: string;
  status: string | null;
  endTime: Date;
  currentPrice: number;
  bidIncrement: number;
  buyNowPrice: number | null;
  reservePrice: number | null;
  totalBids: number;
  autoExtendEnabled: boolean | null;
  autoExtendMinutes: number | null;
  gadgetId: string | null;
  /** The auction's seller (the gadget's, else the auction's own seller_id). */
  sellerId: string | null;
  /** Both seller columns, for the "your own auction" check. */
  sellerIds: string[];
  title: string | null;
};

type LockedAuctionRow = {
  id: string;
  status: string | null;
  end_ms: number;
  current_price: unknown;
  bid_increment: unknown;
  buy_now_price: unknown;
  reserve_price: unknown;
  total_bids: number | null;
  auto_extend_enabled: boolean | null;
  auto_extend_minutes: number | null;
  gadget_id: string | null;
  auction_seller_id: string | null;
  gadget_seller_id: string | null;
  title: string | null;
};

/**
 * Row lock on the auction for the rest of the transaction, so two bids (or a bid and buy-now, or
 * a bid and the end-of-auction job) on the same auction run one after the other instead of both
 * reading the same current price. Returns the auction as locked (lock and read in one round trip:
 * a locked row always comes back in its latest committed version); null when there's no such
 * auction. The end time is read as epoch milliseconds so the session's time zone can't shift it.
 */
export const lockAuction = async (tx: Prisma.TransactionClient, auctionId: string): Promise<LockedAuction | null> => {
  if (!UUID_RE.test(auctionId)) throw new Error('Auction not found');
  const rows = await tx.$queryRaw<LockedAuctionRow[]>`
    SELECT a.id::text AS id, a.status, (EXTRACT(EPOCH FROM a.end_time) * 1000)::float8 AS end_ms,
           a.current_price, a.bid_increment, a.buy_now_price, a.reserve_price, a.total_bids,
           a.auto_extend_enabled, a.auto_extend_minutes, a.gadget_id::text AS gadget_id,
           a.seller_id::text AS auction_seller_id, g.seller_id::text AS gadget_seller_id, g.title
    FROM auctions a LEFT JOIN gadgets g ON g.id = a.gadget_id
    WHERE a.id = ${auctionId}::uuid
    FOR UPDATE OF a`;
  const r = rows?.[0];
  if (!r) return null;
  return {
    id: r.id,
    status: r.status,
    endTime: new Date(Number(r.end_ms)),
    currentPrice: toNumber(r.current_price),
    bidIncrement: toNumber(r.bid_increment),
    buyNowPrice: r.buy_now_price == null ? null : toNumber(r.buy_now_price),
    reservePrice: r.reserve_price == null ? null : toNumber(r.reserve_price),
    totalBids: Number(r.total_bids ?? 0),
    autoExtendEnabled: r.auto_extend_enabled,
    autoExtendMinutes: r.auto_extend_minutes,
    gadgetId: r.gadget_id,
    sellerId: r.gadget_seller_id ?? r.auction_seller_id,
    sellerIds: [r.gadget_seller_id, r.auction_seller_id].filter((id): id is string => !!id),
    title: r.title,
  };
};

/**
 * Why this account can't bid or buy right now. The app reads `code` (BIDDING_FEE_DUE and
 * BIDDING_PAUSED open the Account screen, where the fee can be paid).
 */
export class BiddingBlockedError extends Error {
  constructor(
    message: string,
    public code:
      | 'ACCOUNT_SUSPENDED'
      | 'STAFF_CANNOT_BID'
      | 'BIDDING_PAUSED'
      | 'BIDDING_FEE_DUE'
      | 'SAME_DEVICE_AS_SELLER'
      | 'SAME_CARD_AS_SELLER',
    public data: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'BiddingBlockedError';
  }
}

/** Unpaid ₦5,000 fees after missed payments (see missedPayment.service payFees). */
export const feeDueFor = async (
  client: { missedPayment: Pick<Prisma.TransactionClient['missedPayment'], 'aggregate'> },
  userId: string
) => {
  const due = await client.missedPayment.aggregate({
    where: { userId, feeAmount: { gt: 0 }, feePaidAt: null },
    _sum: { feeAmount: true },
  });
  return toNumber(due._sum.feeAmount);
};

type BidderRow = {
  is_active: boolean | null;
  role: string;
  paused_until_ms: number | null;
  fee_due: unknown;
  same_device: boolean;
  same_card: boolean;
};

/**
 * Who may bid or buy now (placeBid and buyNow, so REST, socket and auto-bids all agree):
 * active accounts that aren't store staff, aren't in a missed-payment pause, owe no fee, and
 * (owner's fraud rule, 2026-12-02) aren't on the seller's own phone or card for this listing.
 * One round trip: the account, its unpaid fees and the seller checks together.
 *
 * The seller's phones are every phone the seller or their store staff used the app on
 * (user_devices) or trusted for 2-step; the bidder's are theirs plus `deviceHash`, the phone this
 * request came from (so a bid from a phone we haven't recorded yet still counts).
 */
const assertCanBid = async (
  tx: Prisma.TransactionClient,
  bidderId: string,
  now: Date,
  against: { sellerId?: string | null; deviceHash?: string } = {}
) => {
  const sellerId = against.sellerId ?? null;
  const deviceHash = against.deviceHash ?? null;
  const rows = await tx.$queryRaw<BidderRow[]>`
    SELECT u.is_active, u.role,
      (EXTRACT(EPOCH FROM u.bidding_paused_until) * 1000)::float8 AS paused_until_ms,
      (SELECT COALESCE(SUM(m.fee_amount), 0) FROM missed_payments m
        WHERE m.user_id = u.id AND m.fee_amount > 0 AND m.fee_paid_at IS NULL) AS fee_due,
      (${sellerId}::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM (
          SELECT device_hash FROM user_devices WHERE user_id = u.id
          UNION SELECT device_hash FROM trusted_devices WHERE user_id = u.id
          UNION SELECT ${deviceHash}::varchar WHERE ${deviceHash}::varchar IS NOT NULL
        ) mine
        JOIN (
          SELECT device_hash FROM user_devices WHERE user_id IN (
            SELECT ${sellerId}::uuid UNION SELECT user_id FROM store_staff WHERE seller_id = ${sellerId}::uuid)
          UNION SELECT device_hash FROM trusted_devices WHERE user_id IN (
            SELECT ${sellerId}::uuid UNION SELECT user_id FROM store_staff WHERE seller_id = ${sellerId}::uuid)
        ) theirs USING (device_hash)
      )) AS same_device,
      (${sellerId}::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM saved_cards b JOIN saved_cards s ON s.signature = b.signature
        WHERE b.user_id = u.id AND s.user_id = ${sellerId}::uuid
      )) AS same_card
    FROM users u
    WHERE u.id = ${bidderId}::uuid`;
  const bidder = rows?.[0];
  // A socket opened before a suspension stays connected, so check here too.
  if (!bidder || bidder.is_active === false) {
    throw new BiddingBlockedError('This account is suspended. Please contact support.', 'ACCOUNT_SUSPENDED');
  }
  // Store staff accounts can't bid (it would let a store bid up its own listings).
  if (bidder.role === 'staff') {
    throw new BiddingBlockedError("Store staff accounts can't bid.", 'STAFF_CANNOT_BID');
  }
  // 3 missed payments in the lookback window pause bidding for a while.
  const pausedUntil = bidder.paused_until_ms == null ? null : new Date(Number(bidder.paused_until_ms));
  if (pausedUntil && pausedUntil > now) {
    const until = pausedUntil.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Africa/Lagos' });
    throw new BiddingBlockedError(
      `Bidding is paused on your account until ${until} because of missed payments.`,
      'BIDDING_PAUSED',
      { until: pausedUntil.toISOString() }
    );
  }
  // Every missed payment carries a fee that must be paid before bidding again.
  const feeDue = toNumber(bidder.fee_due);
  if (feeDue > 0) {
    throw new BiddingBlockedError(
      `You missed a payment deadline. Pay the ₦${feeDue.toLocaleString()} fee to bid again.`,
      'BIDDING_FEE_DUE',
      { fee_due: feeDue }
    );
  }
  // Shill bidding: the seller (or their store) bidding up their own listing from another account.
  if (bidder.same_device) {
    throw new BiddingBlockedError(
      "You can't bid on or buy this listing, because your account and the seller's have been used on the same phone.",
      'SAME_DEVICE_AS_SELLER'
    );
  }
  if (bidder.same_card) {
    throw new BiddingBlockedError(
      "You can't bid on or buy this listing, because your account and the seller's use the same card.",
      'SAME_CARD_AS_SELLER'
    );
  }
};

/** endAuction found the end time moved (a late bid extended it): leave it for a later tick. */
export class AuctionNotDueError extends Error {
  constructor(auctionId: string) {
    super(`Auction ${auctionId} was extended and hasn't ended yet`);
    this.name = 'AuctionNotDueError';
  }
}

/**
 * Anti-snipe: a bid inside the last `autoExtendMinutes` (default 5) moves the end to that many
 * minutes after the bid, never earlier than it was: max(current end, bid time + minutes).
 * null = the end stays where it is.
 */
export const antiSnipeEnd = (
  a: { autoExtendEnabled: boolean | null; autoExtendMinutes: number | null; endTime: Date },
  bidAt: Date
): Date | null => {
  if (!a.autoExtendEnabled) return null;
  const windowMs = (a.autoExtendMinutes || 5) * 60_000;
  const end = a.endTime.getTime();
  if (end - bidAt.getTime() > windowMs) return null;
  const next = Math.max(end, bidAt.getTime() + windowMs);
  return next > end ? new Date(next) : null;
};

/** The seller's own account can't bid on or buy their listing. */
const isOwnAuction = (a: LockedAuction, userId: string) => a.sellerIds.includes(userId);

/**
 * Lock the bidder's wallet (always after the auction lock) and read it. Its own columns come back
 * in their latest version; holds are read in the next statement, after the lock, so bids fired
 * at once on different auctions can't each see the same free ₦1,000.
 */
const lockWallet = async (tx: Prisma.TransactionClient, userId: string) => {
  const rows = await tx.$queryRaw<{ id: string; balance: unknown; is_locked: boolean | null }[]>`
    SELECT id::text AS id, balance, is_locked FROM wallets WHERE user_id = ${userId}::uuid FOR UPDATE`;
  const w = rows?.[0];
  return w ? { id: w.id, balance: toNumber(w.balance), isLocked: w.is_locked === true } : null;
};

/** Everything held on a wallet, and this bidder's hold on this auction if they already have one. */
const holdsOf = async (tx: Prisma.TransactionClient, walletId: string, auctionId: string, bidderId: string) => {
  const rows = await tx.$queryRaw<{ held: unknown; hold_here: string | null }[]>`
    SELECT COALESCE(SUM(h.amount), 0) AS held,
           (array_agg(h.id::text) FILTER (WHERE b.auction_id = ${auctionId}::uuid AND b.bidder_id = ${bidderId}::uuid))[1] AS hold_here
    FROM bid_holds h
    LEFT JOIN bids b ON b.id = h.bid_id
    WHERE h.wallet_id = ${walletId}::uuid AND h.status = 'held'`;
  return { held: toNumber(rows?.[0]?.held), holdHere: rows?.[0]?.hold_here ?? null };
};

/** Where the auction stands after a bid: what the live screens and the seller alert need. */
export type BidAuctionState = {
  id: string;
  current_price: number;
  total_bids: number;
  end_time: string;
  /** Anti-snipe moved the end (old and new end), or null. */
  extended: { from: string; to: string; minutes: number } | null;
};

/**
 * Place a bid on an auction. Optional `deviceHash`: the phone the bid came from (X-Device-Id).
 */
export const placeBid = async (
  bidderId: string,
  data: PlaceBidRequest,
  opts: { isAutoBid?: boolean; deviceHash?: string } = {}
): Promise<{ bid: Bid; previousHighBidderId?: string; auction: BidAuctionState }> => {
  const result = await prisma.$transaction(async tx => {
    // Maintenance pauses all bidding (REST, socket and auto-bids all come through here).
    await assertBiddingOpen(tx);
    const auction = await lockAuction(tx, data.auction_id);

    if (!auction) {
      throw new Error('Auction not found');
    }

    // Validate auction status
    if (auction.status !== 'active') {
      throw new Error('Auction is not active');
    }

    // Check if auction has ended
    const now = new Date();
    if (auction.endTime <= now) {
      throw new Error('Auction has ended');
    }

    // Prevent seller from bidding on their own auction
    if (isOwnAuction(auction, bidderId)) {
      throw new Error('You cannot bid on your own auction');
    }

    await assertCanBid(tx, bidderId, now, { sellerId: auction.sellerId, deviceHash: opts.deviceHash });

    // Validate bid amount
    const minimumBid = auction.currentPrice + auction.bidIncrement;

    if (data.amount < minimumBid) {
      throw new Error(`Minimum bid is ₦${minimumBid.toLocaleString()}`);
    }

    // Mark the previous winning bid outbid, and learn who to tell (one statement).
    const outbid = await tx.$queryRaw<{ bidder_id: string | null }[]>`
      UPDATE bids SET is_winning = false, status = 'outbid'
      WHERE auction_id = ${data.auction_id}::uuid AND is_winning = true
      RETURNING bidder_id::text AS bidder_id`;
    const previousHighBidderId = outbid?.find(r => r.bidder_id)?.bidder_id ?? undefined;

    // Lock the bidder's wallet too (always after the auction lock), then read its holds.
    const wallet = await lockWallet(tx, bidderId);

    if (!wallet) {
      throw new Error('Wallet not found');
    }
    if (wallet.isLocked) {
      throw new Error('Your wallet is locked. Contact support from Help.');
    }

    // Losers' holds are released when the auction ends, not when they're outbid (DECISIONS).
    const holds = await holdsOf(tx, wallet.id, data.auction_id, bidderId);
    const actualAvailableBalance = wallet.balance - holds.held;

    if (!holds.holdHere && actualAvailableBalance < BID_COMMITMENT_AMOUNT) {
      throw new Error(
        `You need at least ₦${BID_COMMITMENT_AMOUNT.toLocaleString()} available in your wallet to bid. Available: ₦${actualAvailableBalance.toLocaleString()}`
      );
    }

    // Create new bid
    const bid = await tx.bid.create({
      data: {
        auctionId: data.auction_id,
        bidderId,
        amount: data.amount,
        isWinning: true,
        isAutoBid: opts.isAutoBid === true,
        status: 'active',
      },
    });

    if (holds.holdHere) {
      // User already has a ₦1,000 hold active for this auction — re-link to new bid without creating duplicate transactions
      await tx.bidHold.update({
        where: { id: holds.holdHere },
        data: { bidId: bid.id },
      });
    } else {
      // Create new bid hold and transaction
      await tx.bidHold.create({
        data: {
          bidId: bid.id,
          walletId: wallet.id,
          amount: BID_COMMITMENT_AMOUNT,
          status: 'held',
        },
      });

      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          transactionType: 'bid_hold',
          amount: BID_COMMITMENT_AMOUNT,
          balanceBefore: wallet.balance,
          balanceAfter: wallet.balance,
          description: 'Commitment hold for bid on auction',
          status: 'completed',
        },
      });
    }

    // New price and bid count, and the anti-snipe end time when the bid is late (one update).
    const bidAt = bid.bidTime ?? now;
    const newEnd = antiSnipeEnd(auction, bidAt);
    await tx.auction.update({
      where: { id: data.auction_id },
      data: {
        currentPrice: data.amount,
        totalBids: { increment: 1 },
        ...(newEnd ? { endTime: newEnd } : {}),
      },
    });

    if (newEnd) {
      logger.info(`Auction ${data.auction_id} extended to ${newEnd.toISOString()} by a late bid`);
    }

    logger.info(
      `Bid placed: ${bid.id} - ₦${data.amount} on auction ${data.auction_id} by ${bidderId}`
    );

    const state: BidAuctionState = {
      id: data.auction_id,
      current_price: data.amount,
      total_bids: auction.totalBids + 1,
      end_time: (newEnd ?? auction.endTime).toISOString(),
      extended: newEnd
        ? {
            from: auction.endTime.toISOString(),
            to: newEnd.toISOString(),
            minutes: Math.max(1, Math.round((newEnd.getTime() - auction.endTime.getTime()) / 60_000)),
          }
        : null,
    };
    return { bid: transformBid(bid), previousHighBidderId, auction: state };
  });
  // Everyone watching sees the new end time (REST, socket and auto-bids all come through here).
  // Lazy imports: socket.service and the alerts import this file.
  const extended = result.auction.extended;
  if (extended) {
    import('../socket/socket.service')
      .then(s => s.broadcastAuctionExtended(data.auction_id, new Date(extended.to), extended.minutes))
      .catch(err => logger.error('Auction extended broadcast failed:', err));
  }
  // Tell the seller (one alert per listing, kept up to date).
  import('../seller/sellerAlerts')
    .then(a => a.notifySellerNewBid(data.auction_id))
    .catch(err => logger.error('Seller new-bid alert failed:', err));
  return result;
};

/**
 * Buy now - instantly win the auction. Takes the same ₦1,000 commitment as a first bid (owner,
 * 2026-12-02): a hold on the buyer's wallet (their earlier bid's hold here is reused), released
 * when they pay, kept with the ₦5,000 fee if they don't pay in time (order.service
 * expirePendingOrders). Optional `deviceHash`: the phone it came from (X-Device-Id).
 */
export const buyNow = async <T = undefined>(
  buyerId: string,
  auctionId: string,
  /**
   * Runs inside the same transaction once the winning bid exists (the controller creates the
   * order here), so a failure rolls the whole purchase back instead of leaving an ended auction
   * with no order.
   */
  afterBid?: (tx: Prisma.TransactionClient, bid: Bid) => Promise<T>,
  opts: { deviceHash?: string } = {}
): Promise<{ bid: Bid; after?: T }> => {
  logger.info(`BuyNow: Starting for buyer=${buyerId}, auction=${auctionId}`);

  return prisma.$transaction(async tx => {
    await assertBiddingOpen(tx);
    const auction = await lockAuction(tx, auctionId);

    if (!auction) {
      logger.error('BuyNow: Auction not found');
      throw new Error('Auction not found');
    }

    // Same rules as bidding: no suspended, staff, paused or fee-owing buyers, nor the seller's phone or card.
    await assertCanBid(tx, buyerId, new Date(), { sellerId: auction.sellerId, deviceHash: opts.deviceHash });

    logger.info(
      `BuyNow: Auction found - status=${auction.status}, buy_now_price=${auction.buyNowPrice}`
    );

    // Validate auction status
    if (auction.status !== 'active') {
      logger.error(`BuyNow: Auction not active - status=${auction.status}`);
      throw new Error('Auction is not active');
    }

    // Past its end time but not yet closed by the job: same answer as a late bid.
    if (auction.endTime <= new Date()) {
      throw new Error('Auction has ended');
    }

    // Check if buy now is available
    if (!auction.buyNowPrice) {
      logger.error('BuyNow: Buy now price not set');
      throw new Error('Buy now is not available for this auction');
    }

    // Once bids reach the buy-now price, buying at it would beat the top bidder for the same or
    // less: buy now closes and the auction carries on (2026-12-02).
    if (auction.totalBids > 0 && auction.currentPrice >= auction.buyNowPrice) {
      throw new Error('Bids have reached the buy-now price, so buy now has closed. You can still bid.');
    }

    // Prevent seller from buying their own item
    if (isOwnAuction(auction, buyerId)) {
      logger.error(`BuyNow: Seller trying to buy own item`);
      throw new Error('You cannot buy your own item');
    }

    const buyNowPrice = auction.buyNowPrice;
    logger.info(`BuyNow: Buy now price = ${buyNowPrice}`);

    // The ₦1,000 commitment, exactly like a first bid: wallet locked after the auction.
    const wallet = await lockWallet(tx, buyerId);
    if (!wallet) {
      throw new Error('Wallet not found');
    }
    if (wallet.isLocked) {
      throw new Error('Your wallet is locked. Contact support from Help.');
    }
    const holds = await holdsOf(tx, wallet.id, auctionId, buyerId);
    const available = wallet.balance - holds.held;
    if (!holds.holdHere && available < BID_COMMITMENT_AMOUNT) {
      throw new Error(
        `You need at least ₦${BID_COMMITMENT_AMOUNT.toLocaleString()} available in your wallet to buy now. Available: ₦${available.toLocaleString()}`
      );
    }

    // Mark all previous bids as outbid
    await tx.bid.updateMany({
      where: { auctionId },
      data: { isWinning: false, status: 'outbid' },
    });

    // The winning bid (paid for through the order; the hold is the commitment)
    const bid = await tx.bid.create({
      data: {
        auctionId,
        bidderId: buyerId,
        amount: buyNowPrice,
        isWinning: true,
        isAutoBid: false,
        isBuyNow: true,
        status: 'won',
      },
    });

    if (holds.holdHere) {
      // They already bid here: that ₦1,000 is now the buy-now commitment (no second hold).
      await tx.bidHold.update({ where: { id: holds.holdHere }, data: { bidId: bid.id } });
    } else {
      await tx.bidHold.create({
        data: { bidId: bid.id, walletId: wallet.id, amount: BID_COMMITMENT_AMOUNT, status: 'held' },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          transactionType: 'bid_hold',
          amount: BID_COMMITMENT_AMOUNT,
          balanceBefore: wallet.balance,
          balanceAfter: wallet.balance,
          description: 'Commitment hold for buy now',
          status: 'completed',
        },
      });
    }

    // End the auction immediately
    await tx.auction.update({
      where: { id: auctionId },
      data: {
        status: 'ended',
        currentPrice: buyNowPrice,
        winnerId: buyerId,
        totalBids: { increment: 1 },
        endTime: new Date(),
      },
    });

    // Sold, like an auction that ends with a winner (it used to stay 'listed'). If the buyer
    // doesn't pay it goes back to 'approved' for the seller to relist (order.service).
    if (auction.gadgetId) {
      await tx.gadget.update({ where: { id: auction.gadgetId }, data: { status: 'sold' } });
    }

    // Everyone else's holds go back now, each with its ledger row.
    await walletService.releaseAuctionHolds(tx, auctionId, { keepBidId: bid.id });

    logger.info(
      `Buy now executed: ${bid.id} - ₦${buyNowPrice} on auction ${auctionId} by ${buyerId}`
    );

    const won = transformBid(bid);
    const after = afterBid ? await afterBid(tx, won) : undefined;
    return { bid: won, after };
  });
};

/**
 * Get bid by ID
 */
export const getBidById = async (
  bidId: string
): Promise<BidWithBidder | null> => {
  const bid = await prisma.bid.findUnique({
    where: { id: bidId },
    include: {
      bidder: {
        select: {
          id: true,
          fullName: true,
          avatarUrl: true,
        },
      },
    },
  });

  if (!bid) {
    return null;
  }

  return {
    ...transformBid(bid),
    bidder: {
      id: bid.bidder?.id,
      full_name: bid.bidder?.fullName,
      avatar_url: bid.bidder?.avatarUrl,
    },
  } as BidWithBidder;
};

/**
 * Get bids for an auction
 */
export const getAuctionBids = async (
  auctionId: string,
  page: number = 1,
  limit: number = 20
): Promise<{ bids: BidWithBidder[]; total: number }> => {
  const [bids, total] = await Promise.all([
    prisma.bid.findMany({
      where: { auctionId },
      include: {
        bidder: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: [{ amount: 'desc' }, { bidTime: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.bid.count({ where: { auctionId } }),
  ]);

  return {
    bids: bids.map(bid => ({
      ...transformBid(bid),
      // Anonymous to other users; see utils/bidderLabel.
      bidder: {
        id: '',
        full_name: bidderLabel(bid.bidder?.id),
        avatar_url: undefined,
      },
    })) as unknown as BidWithBidder[],
    total,
  };
};

/**
 * Get user's bids
 */
export const getUserBids = async (
  userId: string,
  page: number = 1,
  limit: number = 20,
  status?: BidStatus
): Promise<{ bids: any[]; total: number }> => {
  const where: any = { bidderId: userId };
  if (status) {
    where.status = status;
  }

  const [bids, total] = await Promise.all([
    prisma.bid.findMany({
      where,
      include: {
        auction: {
          include: {
            gadget: {
              select: {
                title: true,
                images: true,
              },
            },
          },
        },
      },
      orderBy: { bidTime: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.bid.count({ where }),
  ]);

  return {
    bids: bids.map(bid => ({
      ...transformBid(bid),
      auction_id: bid.auctionId,
      current_price: toNumber(bid.auction?.currentPrice),
      end_time: bid.auction?.endTime?.toISOString(),
      auction_status: bid.auction?.status,
      gadget_title: bid.auction?.gadget?.title,
      gadget_images: bid.auction?.gadget?.images,
    })),
    total,
  };
};

/**
 * Get user's active bids (currently winning)
 */
export const getUserActiveBids = async (userId: string): Promise<any[]> => {
  const bids = await prisma.bid.findMany({
    where: {
      bidderId: userId,
      isWinning: true,
      auction: { status: 'active' },
    },
    include: {
      auction: {
        include: {
          gadget: {
            select: {
              title: true,
              images: true,
            },
          },
        },
      },
      bidHold: {
        where: { status: 'held' },
        select: { amount: true },
      },
    },
    orderBy: { auction: { endTime: 'asc' } },
  });

  return bids.map(bid => ({
    ...transformBid(bid),
    auction_id: bid.auctionId,
    current_price: toNumber(bid.auction?.currentPrice),
    end_time: bid.auction?.endTime?.toISOString(),
    auction_status: bid.auction?.status,
    gadget_title: bid.auction?.gadget?.title,
    gadget_images: bid.auction?.gadget?.images,
    held_amount: bid.bidHold ? toNumber(bid.bidHold.amount) : null,
  }));
};

/**
 * Get highest bid for an auction
 */
export const getHighestBid = async (auctionId: string): Promise<Bid | null> => {
  const bid = await prisma.bid.findFirst({
    where: { auctionId, isWinning: true },
    orderBy: { amount: 'desc' },
  });

  return bid ? transformBid(bid) : null;
};

/**
 * End auction and determine winner
 */
export const endAuction = async <T = undefined>(
  auctionId: string,
  /**
   * Runs inside the same transaction when someone won (the job creates the order here), so an
   * ended auction always has its order: if this throws, the auction isn't ended either and the
   * next run tries again.
   */
  onWinner?: (tx: Prisma.TransactionClient, winnerId: string, finalPrice: number) => Promise<T>
): Promise<{
  winnerId?: string;
  finalPrice?: number;
  reserveMet: boolean;
  /** What onWinner returned (when it ran). */
  won?: T;
}> => {
  return prisma.$transaction(async tx => {
    // Waits for any bid in flight, so a last-second bid's anti-snipe extension is seen below.
    const auction = await lockAuction(tx, auctionId);

    if (!auction) {
      throw new Error('Auction not found');
    }

    // Only end active auctions
    if (auction.status !== 'active') {
      throw new Error('Auction is not active');
    }

    if (auction.endTime > new Date()) {
      throw new AuctionNotDueError(auctionId);
    }

    // Get winning bid
    const winningBid = await tx.bid.findFirst({
      where: { auctionId, isWinning: true },
    });

    let winnerId: string | undefined;
    let finalPrice: number | undefined;
    let reserveMet = true;

    if (winningBid) {
      winnerId = winningBid.bidderId || undefined;
      finalPrice = toNumber(winningBid.amount);

      // Check if reserve price was met
      if (auction.reservePrice != null) {
        reserveMet = finalPrice >= auction.reservePrice;
      }

      if (reserveMet) {
        // Mark winning bid as won
        await tx.bid.update({
          where: { id: winningBid.id },
          data: { status: 'won' },
        });

        // Update auction with winner
        await tx.auction.update({
          where: { id: auctionId },
          data: { status: 'ended', winnerId },
        });

        // Update gadget status to sold
        if (auction.gadgetId) {
          await tx.gadget.update({
            where: { id: auction.gadgetId },
            data: { status: 'sold' },
          });
        }

        // Release all non-winning bid holds (one statement, one ledger row each)
        await walletService.releaseAuctionHolds(tx, auctionId, { keepBidId: winningBid.id });

        logger.info(
          `Auction ${auctionId} ended. Winner: ${winnerId}, Final price: ₦${finalPrice}`
        );
      } else {
        // Reserve not met - release all holds and cancel
        await tx.auction.update({
          where: { id: auctionId },
          data: { status: 'cancelled' },
        });

        if (auction.gadgetId) {
          await tx.gadget.update({
            where: { id: auction.gadgetId },
            data: { status: 'approved' },
          });
        }

        // Release all bid holds (one statement, one ledger row each)
        await walletService.releaseAuctionHolds(tx, auctionId);

        logger.info(
          `Auction ${auctionId} ended without winner - reserve price not met`
        );
      }
    } else {
      // No bids - end auction without winner
      await tx.auction.update({
        where: { id: auctionId },
        data: { status: 'ended' },
      });

      if (auction.gadgetId) {
        await tx.gadget.update({
          where: { id: auction.gadgetId },
          data: { status: 'approved' },
        });
      }

      logger.info(`Auction ${auctionId} ended with no bids`);
    }

    // It's over either way: nobody's auto-bid keeps running.
    await tx.autoBid.updateMany({
      where: { auctionId, isActive: true },
      data: { isActive: false, updatedAt: new Date() },
    });

    const won =
      onWinner && winnerId && finalPrice !== undefined && reserveMet
        ? await onWinner(tx, winnerId, finalPrice)
        : undefined;

    return { winnerId, finalPrice, reserveMet, won };
  });
};

/**
 * Get auctions ending soon (for background job)
 */
export const getAuctionsEndingSoon = async (
  withinMinutes: number = 5
): Promise<any[]> => {
  const now = new Date();
  const threshold = new Date(now.getTime() + withinMinutes * 60 * 1000);

  const auctions = await prisma.auction.findMany({
    where: {
      status: 'active',
      endTime: {
        lte: threshold,
        gt: now,
      },
    },
  });

  return auctions.map(a => ({
    id: a.id,
    gadget_id: a.gadgetId,
    seller_id: a.sellerId,
    end_time: a.endTime,
    status: a.status,
  }));
};

/**
 * Get expired auctions (for background job)
 */
export const getExpiredAuctions = async (): Promise<any[]> => {
  const auctions = await prisma.auction.findMany({
    where: {
      status: 'active',
      endTime: { lte: new Date() },
    },
  });

  return auctions.map(a => ({
    id: a.id,
    gadget_id: a.gadgetId,
    seller_id: a.sellerId,
    end_time: a.endTime,
    status: a.status,
  }));
};

/**
 * Activate scheduled auctions (for background job)
 */
export const activateScheduledAuctions = async (): Promise<number> => {
  const result = await prisma.auction.updateMany({
    where: {
      status: 'scheduled',
      startTime: { lte: new Date() },
    },
    data: { status: 'active' },
  });

  if (result.count > 0) {
    logger.info(`Activated ${result.count} scheduled auctions`);
  }

  return result.count;
};
