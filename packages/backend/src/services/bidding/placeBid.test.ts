/**
 * placeBid's and buyNow's rules, against an in-memory transaction (no database). What they check
 * and in which order; the real row locks under concurrency are proven by the payment E2E harness.
 */

let mockTx: FakeTx;
const mockAssertBiddingOpen = jest.fn(async (_tx: unknown) => undefined);
const mockReleaseAuctionHolds = jest.fn(async (_tx: unknown, _auctionId: string, _opts?: { keepBidId?: string }) => 0);
const mockBroadcastExtended = jest.fn((_id: string, _end: Date, _minutes: number) => undefined);

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: { $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx) },
}));
jest.mock('../app/appConfig.service', () => ({
  assertBiddingOpen: (tx: unknown) => mockAssertBiddingOpen(tx),
}));
jest.mock('../wallet/wallet.service', () => ({
  releaseAuctionHolds: (tx: unknown, id: string, opts?: { keepBidId?: string }) => mockReleaseAuctionHolds(tx, id, opts),
}));
jest.mock('../seller/sellerAlerts', () => ({ notifySellerNewBid: async () => undefined }));
jest.mock('../socket/socket.service', () => ({
  broadcastAuctionExtended: (id: string, end: Date, minutes: number) => mockBroadcastExtended(id, end, minutes),
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { BID_COMMITMENT_AMOUNT } from '@gadget-bidding/shared';
import { BiddingBlockedError, antiSnipeEnd, buyNow, placeBid } from './bidding.service';

const AUCTION_ID = '0b7c6a52-2f4e-4c1a-9a43-3d8f2d1e5a10';
const SELLER_ID = 'seller-1';
const BIDDER_ID = 'bidder-1';
const MINUTE = 60_000;

type State = {
  auction: Record<string, any> | null;
  bidder: { biddingPausedUntil: Date | null; role: string; isActive: boolean | null } | null;
  feeDue: number;
  sameDevice: boolean;
  sameCard: boolean;
  wallet: { id: string; balance: number; isLocked: boolean; bidHolds: Array<{ amount: number }> } | null;
  previousHold: { id: string; walletId: string } | null;
  highBidderId: string | null;
};

/** Which raw statement this is (the SQL text, whitespace squashed). */
const sqlOf = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ');

const makeTx = (s: State) => ({
  $queryRaw: jest.fn(async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const sql = sqlOf(strings);
    if (/FROM auctions a LEFT JOIN gadgets g/.test(sql)) {
      const a = s.auction;
      return a
        ? [
            {
              id: a.id,
              status: a.status,
              end_ms: (a.endTime as Date).getTime(),
              current_price: a.currentPrice,
              bid_increment: a.bidIncrement,
              buy_now_price: a.buyNowPrice ?? null,
              reserve_price: a.reservePrice ?? null,
              total_bids: a.totalBids ?? 0,
              auto_extend_enabled: a.autoExtendEnabled,
              auto_extend_minutes: a.autoExtendMinutes,
              gadget_id: 'gadget-1',
              auction_seller_id: a.sellerId ?? null,
              gadget_seller_id: a.gadget?.sellerId ?? null,
              title: 'iPhone 13',
            },
          ]
        : [];
    }
    if (/FROM users u/.test(sql)) {
      const b = s.bidder;
      return b
        ? [
            {
              is_active: b.isActive,
              role: b.role,
              paused_until_ms: b.biddingPausedUntil ? b.biddingPausedUntil.getTime() : null,
              fee_due: s.feeDue,
              same_device: s.sameDevice,
              same_card: s.sameCard,
            },
          ]
        : [];
    }
    if (/^ ?UPDATE bids SET is_winning = false/.test(sql)) {
      return s.highBidderId ? [{ bidder_id: s.highBidderId }] : [];
    }
    if (/FROM wallets WHERE user_id = \?::uuid FOR UPDATE/.test(sql)) {
      return s.wallet ? [{ id: s.wallet.id, balance: s.wallet.balance, is_locked: s.wallet.isLocked }] : [];
    }
    if (/FROM bid_holds h/.test(sql)) {
      const held = (s.wallet?.bidHolds ?? []).reduce((sum, h) => sum + h.amount, 0);
      return [{ held, hold_here: s.previousHold?.id ?? null }];
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  }),
  auction: { update: jest.fn(async () => ({})) },
  gadget: { update: jest.fn(async () => ({})) },
  bid: {
    findFirst: jest.fn(async () => null),
    updateMany: jest.fn(async () => ({ count: 0 })),
    create: jest.fn(async ({ data }: { data: Record<string, any> }) => ({ id: 'bid-new', bidTime: new Date(), ...data })),
  },
  bidHold: {
    update: jest.fn(async () => ({})),
    create: jest.fn(async () => ({})),
  },
  walletTransaction: { create: jest.fn(async (_args: { data: Record<string, unknown> }) => ({})) },
});
type FakeTx = ReturnType<typeof makeTx>;

/** An active auction at ₦10,000 with ₦500 steps, ending in an hour; a bidder with ₦5,000 free. */
const setup = (over: { auction?: Record<string, any> | null } & Partial<Omit<State, 'auction'>> = {}) => {
  const { auction, ...rest } = over;
  const state: State = {
    auction:
      auction === null
        ? null
        : {
            id: AUCTION_ID,
            status: 'active',
            currentPrice: 10000,
            bidIncrement: 500,
            buyNowPrice: 50000,
            endTime: new Date(Date.now() + 60 * MINUTE),
            autoExtendEnabled: false,
            autoExtendMinutes: 5,
            totalBids: 3,
            gadget: { sellerId: SELLER_ID },
            ...auction,
          },
    bidder: { biddingPausedUntil: null, role: 'bidder', isActive: true },
    feeDue: 0,
    sameDevice: false,
    sameCard: false,
    wallet: { id: 'wallet-1', balance: 5000, isLocked: false, bidHolds: [] },
    previousHold: null,
    highBidderId: null,
    ...rest,
  };
  mockTx = makeTx(state);
  return mockTx;
};

const bid = (amount: number, bidderId = BIDDER_ID, opts?: { isAutoBid?: boolean; deviceHash?: string }) =>
  placeBid(bidderId, { auction_id: AUCTION_ID, amount }, opts);

const rawCalls = (tx: FakeTx) => tx.$queryRaw.mock.calls.map(([strings]) => sqlOf(strings));
const outbidRan = (tx: FakeTx) => rawCalls(tx).some(sql => /UPDATE bids SET is_winning = false/.test(sql));

/** The bid was refused before anything was written. */
const expectNothingWritten = (tx: FakeTx) => {
  expect(outbidRan(tx)).toBe(false);
  expectNoBidOrHold(tx);
};

/**
 * Refused at the wallet: the earlier "outbid" update ran inside the same transaction, which the
 * error rolls back, but no bid, hold, ledger row or new price was written.
 */
const expectNoBidOrHold = (tx: FakeTx) => {
  expect(tx.bid.create).not.toHaveBeenCalled();
  expect(tx.bidHold.create).not.toHaveBeenCalled();
  expect(tx.bidHold.update).not.toHaveBeenCalled();
  expect(tx.walletTransaction.create).not.toHaveBeenCalled();
  expect(tx.auction.update).not.toHaveBeenCalled();
};

const blockedCode = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    if (error instanceof BiddingBlockedError) return { code: error.code, data: error.data, message: error.message };
    throw error;
  }
  throw new Error('Expected the bid to be refused');
};

describe('placeBid: amount', () => {
  it('accepts exactly the current price plus one step', async () => {
    const tx = setup();
    const { bid: placed, auction } = await bid(10500);
    expect(placed).toMatchObject({ amount: 10500, is_winning: true, status: 'active', auction_id: AUCTION_ID });
    expect(tx.auction.update).toHaveBeenCalledWith({
      where: { id: AUCTION_ID },
      data: { currentPrice: 10500, totalBids: { increment: 1 } },
    });
    // Where the auction now stands, for the live screens (no read-back needed).
    expect(auction).toMatchObject({ id: AUCTION_ID, current_price: 10500, total_bids: 4, extended: null });
  });

  it('refuses anything below the current price plus one step, and writes nothing', async () => {
    const tx = setup();
    await expect(bid(10499)).rejects.toThrow(/Minimum bid is ₦10,?500/);
    await expect(bid(10000)).rejects.toThrow(/Minimum bid/);
    expectNothingWritten(tx);
  });

  it('uses the auction’s own step', async () => {
    setup({ auction: { currentPrice: 250000, bidIncrement: 5000 } });
    await expect(bid(254999)).rejects.toThrow(/Minimum bid is ₦255,?000/);
    await expect(bid(255000)).resolves.toBeDefined();
  });

  it('marks the previous winning bid outbid and returns who to notify', async () => {
    const tx = setup({ highBidderId: 'bidder-0' });
    const result = await bid(11000);
    expect(result.previousHighBidderId).toBe('bidder-0');
    const outbid = rawCalls(tx).find(sql => /UPDATE bids SET is_winning = false/.test(sql));
    expect(outbid).toMatch(/status = 'outbid' WHERE auction_id = \?::uuid AND is_winning = true RETURNING bidder_id/);
  });

  it('records auto-bids as auto', async () => {
    const tx = setup();
    await bid(10500, BIDDER_ID, { isAutoBid: true });
    expect(tx.bid.create.mock.calls[0][0].data.isAutoBid).toBe(true);
  });
});

describe('placeBid: the auction', () => {
  it('refuses a malformed auction id before touching the database', async () => {
    const tx = setup();
    await expect(placeBid(BIDDER_ID, { auction_id: 'not-a-uuid', amount: 10500 })).rejects.toThrow('Auction not found');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('refuses an auction that does not exist', async () => {
    setup({ auction: null });
    await expect(bid(10500)).rejects.toThrow('Auction not found');
  });

  it.each(['scheduled', 'ended', 'cancelled', 'paused'])('refuses a %s auction', async status => {
    const tx = setup({ auction: { status } });
    await expect(bid(10500)).rejects.toThrow('Auction is not active');
    expectNothingWritten(tx);
  });

  it('refuses an auction past its end time', async () => {
    const tx = setup({ auction: { endTime: new Date(Date.now() - 1000) } });
    await expect(bid(10500)).rejects.toThrow('Auction has ended');
    expectNothingWritten(tx);
  });

  it('refuses the seller bidding on their own auction', async () => {
    const tx = setup();
    await expect(bid(10500, SELLER_ID)).rejects.toThrow('You cannot bid on your own auction');
    expectNothingWritten(tx);
  });

  it('refuses during maintenance, before taking any lock', async () => {
    const tx = setup();
    mockAssertBiddingOpen.mockRejectedValueOnce(new Error('Bidding is paused for maintenance'));
    await expect(bid(10500)).rejects.toThrow('Bidding is paused for maintenance');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expectNothingWritten(tx);
  });
});

describe('placeBid: who may bid', () => {
  it('refuses a suspended or missing account', async () => {
    setup({ bidder: { biddingPausedUntil: null, role: 'bidder', isActive: false } });
    expect((await blockedCode(bid(10500))).code).toBe('ACCOUNT_SUSPENDED');
    setup({ bidder: null });
    expect((await blockedCode(bid(10500))).code).toBe('ACCOUNT_SUSPENDED');
  });

  it('refuses store staff', async () => {
    const tx = setup({ bidder: { biddingPausedUntil: null, role: 'staff', isActive: true } });
    expect((await blockedCode(bid(10500))).code).toBe('STAFF_CANNOT_BID');
    expectNothingWritten(tx);
  });

  it('refuses while bidding is paused after missed payments, and says until when', async () => {
    const until = new Date(Date.now() + 30 * 24 * 60 * MINUTE);
    const tx = setup({ bidder: { biddingPausedUntil: until, role: 'bidder', isActive: true } });
    const refused = await blockedCode(bid(10500));
    expect(refused.code).toBe('BIDDING_PAUSED');
    expect(refused.data).toEqual({ until: until.toISOString() });
    expectNothingWritten(tx);
  });

  it('allows bidding again once the pause is over', async () => {
    setup({ bidder: { biddingPausedUntil: new Date(Date.now() - 1000), role: 'bidder', isActive: true } });
    await expect(bid(10500)).resolves.toBeDefined();
  });

  it('refuses while a ₦5,000 missed-payment fee is unpaid', async () => {
    const tx = setup({ feeDue: 5000 });
    const refused = await blockedCode(bid(10500));
    expect(refused.code).toBe('BIDDING_FEE_DUE');
    expect(refused.data).toEqual({ fee_due: 5000 });
    expect(refused.message).toMatch(/₦5,?000 fee/);
    expectNothingWritten(tx);
  });

  it('refuses a bidder on the seller’s phone, in plain words, before writing anything', async () => {
    const tx = setup({ sameDevice: true });
    const refused = await blockedCode(bid(10500));
    expect(refused.code).toBe('SAME_DEVICE_AS_SELLER');
    expect(refused.message).toMatch(/same phone/);
    expectNothingWritten(tx);
  });

  it('refuses a bidder using the seller’s saved card', async () => {
    const tx = setup({ sameCard: true });
    const refused = await blockedCode(bid(10500));
    expect(refused.code).toBe('SAME_CARD_AS_SELLER');
    expect(refused.message).toMatch(/same card/);
    expectNothingWritten(tx);
  });

  it('checks the seller and this request’s phone in the same query as the account', async () => {
    const tx = setup();
    await bid(10500, BIDDER_ID, { deviceHash: 'a'.repeat(64) });
    const call = tx.$queryRaw.mock.calls.find(([strings]) => /FROM users u/.test(sqlOf(strings)));
    expect(call).toBeDefined();
    expect(call!.slice(1)).toEqual(expect.arrayContaining([SELLER_ID, 'a'.repeat(64), BIDDER_ID]));
  });
});

describe('placeBid: the ₦1,000 commitment', () => {
  it('is ₦1,000', () => {
    expect(BID_COMMITMENT_AMOUNT).toBe(1000);
  });

  it('holds ₦1,000 on a first bid, with a ledger row that does not move the balance', async () => {
    const tx = setup();
    await bid(10500);
    expect(tx.bidHold.create).toHaveBeenCalledWith({
      data: { bidId: 'bid-new', walletId: 'wallet-1', amount: BID_COMMITMENT_AMOUNT, status: 'held' },
    });
    expect(tx.walletTransaction.create).toHaveBeenCalledTimes(1);
    expect(tx.walletTransaction.create.mock.calls[0][0]).toMatchObject({
      data: { walletId: 'wallet-1', transactionType: 'bid_hold', amount: 1000, balanceBefore: 5000, balanceAfter: 5000 },
    });
  });

  it('counts holds on other auctions: needs ₦1,000 free after them', async () => {
    const short = setup({ wallet: { id: 'wallet-1', balance: 1999, isLocked: false, bidHolds: [{ amount: 1000 }] } });
    await expect(bid(10500)).rejects.toThrow(/at least ₦1,?000 available/);
    expectNoBidOrHold(short);

    setup({ wallet: { id: 'wallet-1', balance: 2000, isLocked: false, bidHolds: [{ amount: 1000 }] } });
    await expect(bid(10500)).resolves.toBeDefined();
  });

  it('reuses the hold on a later bid in the same auction (no second hold, no ledger row)', async () => {
    const tx = setup({
      previousHold: { id: 'hold-1', walletId: 'wallet-1' },
      // Their only ₦1,000 is already held here, so nothing is free; that's fine.
      wallet: { id: 'wallet-1', balance: 1000, isLocked: false, bidHolds: [{ amount: 1000 }] },
    });
    await bid(11000);
    expect(tx.bidHold.update).toHaveBeenCalledWith({ where: { id: 'hold-1' }, data: { bidId: 'bid-new' } });
    expect(tx.bidHold.create).not.toHaveBeenCalled();
    expect(tx.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('refuses a locked wallet', async () => {
    const tx = setup({ wallet: { id: 'wallet-1', balance: 5000, isLocked: true, bidHolds: [] } });
    await expect(bid(10500)).rejects.toThrow(/wallet is locked/);
    expectNoBidOrHold(tx);
  });

  it('refuses when there is no wallet', async () => {
    setup({ wallet: null });
    await expect(bid(10500)).rejects.toThrow('Wallet not found');
  });
});

describe('placeBid: locks (CONSTRAINTS › Money)', () => {
  it('checks maintenance, then locks the auction, then the bidder’s wallet, before reading holds', async () => {
    const tx = setup();
    await bid(10500);
    const sql = rawCalls(tx);
    const at = (re: RegExp) => sql.findIndex(s => re.test(s));
    const auctionLock = at(/FROM auctions a LEFT JOIN gadgets g ON g.id = a.gadget_id WHERE a.id = \?::uuid FOR UPDATE OF a/);
    const walletLock = at(/FROM wallets WHERE user_id = \?::uuid FOR UPDATE/);
    const holdsRead = at(/FROM bid_holds h/);
    expect(auctionLock).toBe(0); // the first statement after the maintenance check
    expect(walletLock).toBeGreaterThan(auctionLock);
    expect(holdsRead).toBeGreaterThan(walletLock);
    expect(tx.$queryRaw.mock.calls[auctionLock][1]).toBe(AUCTION_ID);
    expect(tx.$queryRaw.mock.calls[walletLock][1]).toBe(BIDDER_ID);
    expect(mockAssertBiddingOpen.mock.invocationCallOrder[0]).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[0]);
  });
});

describe('placeBid: anti-sniping', () => {
  it('moves the end to the auction’s minutes after a late bid, and tells everyone watching', async () => {
    const endTime = new Date(Date.now() + 2 * MINUTE);
    const tx = setup({ auction: { autoExtendEnabled: true, autoExtendMinutes: 5, endTime } });
    const before = Date.now();
    const { auction } = await bid(10500);
    const update = (tx.auction.update.mock.calls[0] as any[])[0];
    const newEnd: Date = update.data.endTime;
    // max(current end, bid time + 5 min) = bid time + 5 min, not the old end + 5 min.
    expect(newEnd.getTime()).toBeGreaterThanOrEqual(before + 5 * MINUTE);
    expect(newEnd.getTime()).toBeLessThan(endTime.getTime() + 5 * MINUTE - MINUTE);
    expect(update.data).toMatchObject({ currentPrice: 10500, totalBids: { increment: 1 } }); // one update
    expect(tx.auction.update).toHaveBeenCalledTimes(1);
    expect(auction.end_time).toBe(newEnd.toISOString());
    expect(auction.extended).toMatchObject({ from: endTime.toISOString(), to: newEnd.toISOString(), minutes: 3 });
    await new Promise(resolve => setImmediate(resolve));
    expect(mockBroadcastExtended).toHaveBeenCalledWith(AUCTION_ID, newEnd, 3);
  });

  it('leaves the end alone for earlier bids, or when extending is off', async () => {
    const early = setup({ auction: { autoExtendEnabled: true, autoExtendMinutes: 5, endTime: new Date(Date.now() + 10 * MINUTE) } });
    await bid(10500);
    expect((early.auction.update.mock.calls[0] as any[])[0].data.endTime).toBeUndefined();

    const off = setup({ auction: { autoExtendEnabled: false, endTime: new Date(Date.now() + 2 * MINUTE) } });
    await bid(10500);
    expect((off.auction.update.mock.calls[0] as any[])[0].data.endTime).toBeUndefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(mockBroadcastExtended).not.toHaveBeenCalled();
  });
});

describe('antiSnipeEnd', () => {
  const at = new Date('2026-12-02T12:00:00Z');
  const rule = (endIn: number, minutes: number | null = 5, on: boolean | null = true) => ({
    autoExtendEnabled: on,
    autoExtendMinutes: minutes,
    endTime: new Date(at.getTime() + endIn),
  });

  it('is bid time + minutes inside the window', () => {
    expect(antiSnipeEnd(rule(30_000), at)).toEqual(new Date(at.getTime() + 5 * MINUTE));
    expect(antiSnipeEnd(rule(4 * MINUTE), at)).toEqual(new Date(at.getTime() + 5 * MINUTE));
  });

  it('never moves the end earlier, and does nothing outside the window', () => {
    expect(antiSnipeEnd(rule(5 * MINUTE), at)).toBeNull(); // already exactly 5 minutes away
    expect(antiSnipeEnd(rule(6 * MINUTE), at)).toBeNull();
  });

  it('uses 5 minutes when none is set, and nothing when extending is off', () => {
    expect(antiSnipeEnd(rule(MINUTE, null), at)).toEqual(new Date(at.getTime() + 5 * MINUTE));
    expect(antiSnipeEnd(rule(MINUTE, 10), at)).toEqual(new Date(at.getTime() + 10 * MINUTE));
    expect(antiSnipeEnd(rule(MINUTE, 5, false), at)).toBeNull();
    expect(antiSnipeEnd(rule(MINUTE, 5, null), at)).toBeNull();
  });
});

describe('buyNow: the ₦1,000 commitment (owner, 2026-12-02)', () => {
  const buy = (buyerId = BIDDER_ID, opts?: { deviceHash?: string }) => buyNow(buyerId, AUCTION_ID, undefined, opts);

  it('holds ₦1,000 like a first bid, marks the bid as buy-now, and releases everyone else’s holds', async () => {
    const tx = setup();
    const { bid: won } = await buy();
    expect(won).toMatchObject({ amount: 50000, status: 'won', is_winning: true });
    expect(tx.bid.create.mock.calls[0][0].data).toMatchObject({ isBuyNow: true, status: 'won', amount: 50000 });
    expect(tx.bidHold.create).toHaveBeenCalledWith({
      data: { bidId: 'bid-new', walletId: 'wallet-1', amount: BID_COMMITMENT_AMOUNT, status: 'held' },
    });
    expect(tx.walletTransaction.create.mock.calls[0][0]).toMatchObject({
      data: { transactionType: 'bid_hold', amount: 1000, balanceBefore: 5000, balanceAfter: 5000 },
    });
    expect(mockReleaseAuctionHolds).toHaveBeenCalledWith(tx, AUCTION_ID, { keepBidId: 'bid-new' });
    // Sold, like an auction that ends with a winner.
    expect(tx.gadget.update).toHaveBeenCalledWith({ where: { id: 'gadget-1' }, data: { status: 'sold' } });
  });

  it('reuses the hold from their earlier bid on this auction', async () => {
    const tx = setup({
      previousHold: { id: 'hold-1', walletId: 'wallet-1' },
      wallet: { id: 'wallet-1', balance: 1000, isLocked: false, bidHolds: [{ amount: 1000 }] },
    });
    await buy();
    expect(tx.bidHold.update).toHaveBeenCalledWith({ where: { id: 'hold-1' }, data: { bidId: 'bid-new' } });
    expect(tx.bidHold.create).not.toHaveBeenCalled();
    expect(tx.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('needs ₦1,000 available, and buys nothing without it', async () => {
    const tx = setup({ wallet: { id: 'wallet-1', balance: 1500, isLocked: false, bidHolds: [{ amount: 1000 }] } });
    await expect(buy()).rejects.toThrow(/at least ₦1,?000 available in your wallet to buy now/);
    expect(tx.bid.create).not.toHaveBeenCalled();
    expect(tx.auction.update).not.toHaveBeenCalled();
    expect(mockReleaseAuctionHolds).not.toHaveBeenCalled();
  });

  it('locks the auction, then the wallet, then reads holds', async () => {
    const tx = setup();
    await buy();
    const sql = rawCalls(tx);
    const auctionLock = sql.findIndex(s => /FROM auctions a LEFT JOIN gadgets g/.test(s));
    const walletLock = sql.findIndex(s => /FROM wallets WHERE user_id = \?::uuid FOR UPDATE/.test(s));
    const holdsRead = sql.findIndex(s => /FROM bid_holds h/.test(s));
    expect(auctionLock).toBe(0);
    expect(walletLock).toBeGreaterThan(auctionLock);
    expect(holdsRead).toBeGreaterThan(walletLock);
  });

  it('refuses the seller’s phone, the seller and a fee owed, like a bid', async () => {
    setup({ sameDevice: true });
    expect((await blockedCode(buy(BIDDER_ID, { deviceHash: 'b'.repeat(64) }))).code).toBe('SAME_DEVICE_AS_SELLER');
    setup({ feeDue: 5000 });
    expect((await blockedCode(buy())).code).toBe('BIDDING_FEE_DUE');
    setup();
    await expect(buy(SELLER_ID)).rejects.toThrow('You cannot buy your own item');
  });
});
