/**
 * placeBid's rules, against an in-memory transaction (no database). What it checks and in which
 * order; the real row locks under concurrency are proven by the payment E2E harness.
 */

let mockTx: FakeTx;
const mockAssertBiddingOpen = jest.fn(async (_tx: unknown) => undefined);

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: { $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx) },
}));
jest.mock('../app/appConfig.service', () => ({
  assertBiddingOpen: (tx: unknown) => mockAssertBiddingOpen(tx),
}));
jest.mock('../wallet/wallet.service', () => ({}));
jest.mock('../seller/sellerAlerts', () => ({ notifySellerNewBid: async () => undefined }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { BID_COMMITMENT_AMOUNT } from '@gadget-bidding/shared';
import { BiddingBlockedError, placeBid } from './bidding.service';

const AUCTION_ID = '0b7c6a52-2f4e-4c1a-9a43-3d8f2d1e5a10';
const SELLER_ID = 'seller-1';
const BIDDER_ID = 'bidder-1';
const MINUTE = 60_000;

type State = {
  auction: Record<string, any> | null;
  bidder: { biddingPausedUntil: Date | null; role: string; isActive: boolean | null } | null;
  feeDue: number;
  wallet: { id: string; balance: number; isLocked: boolean; bidHolds: Array<{ amount: number }> } | null;
  previousHold: { id: string; walletId: string } | null;
  highBidderId: string | null;
};

const makeTx = (s: State) => ({
  $queryRaw: jest.fn(async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    void strings;
    return [];
  }),
  auction: { findUnique: jest.fn(async () => s.auction), update: jest.fn(async () => ({})) },
  user: { findUnique: jest.fn(async () => s.bidder) },
  missedPayment: { aggregate: jest.fn(async () => ({ _sum: { feeAmount: s.feeDue || null } })) },
  bid: {
    findFirst: jest.fn(async () => (s.highBidderId ? { bidderId: s.highBidderId } : null)),
    updateMany: jest.fn(async () => ({ count: s.highBidderId ? 1 : 0 })),
    create: jest.fn(async ({ data }: { data: Record<string, any> }) => ({ id: 'bid-new', bidTime: new Date(), ...data })),
  },
  bidHold: {
    findFirst: jest.fn(async () => s.previousHold),
    update: jest.fn(async () => ({})),
    create: jest.fn(async () => ({})),
  },
  wallet: { findUnique: jest.fn(async () => s.wallet) },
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
            endTime: new Date(Date.now() + 60 * MINUTE),
            autoExtendEnabled: false,
            autoExtendMinutes: 5,
            gadget: { sellerId: SELLER_ID },
            ...auction,
          },
    bidder: { biddingPausedUntil: null, role: 'bidder', isActive: true },
    feeDue: 0,
    wallet: { id: 'wallet-1', balance: 5000, isLocked: false, bidHolds: [] },
    previousHold: null,
    highBidderId: null,
    ...rest,
  };
  mockTx = makeTx(state);
  return mockTx;
};

const bid = (amount: number, bidderId = BIDDER_ID, opts?: { isAutoBid?: boolean }) =>
  placeBid(bidderId, { auction_id: AUCTION_ID, amount }, opts);

/** The bid was refused before anything was written. */
const expectNothingWritten = (tx: FakeTx) => {
  expect(tx.bid.updateMany).not.toHaveBeenCalled();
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
    const { bid: placed } = await bid(10500);
    expect(placed).toMatchObject({ amount: 10500, is_winning: true, status: 'active', auction_id: AUCTION_ID });
    expect(tx.auction.update).toHaveBeenCalledWith({
      where: { id: AUCTION_ID },
      data: { currentPrice: 10500, totalBids: { increment: 1 } },
    });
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
    expect(tx.bid.updateMany).toHaveBeenCalledWith({
      where: { auctionId: AUCTION_ID, isWinning: true },
      data: { isWinning: false, status: 'outbid' },
    });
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
    const sql = tx.$queryRaw.mock.calls.map(([strings]) => strings.join('?').replace(/\s+/g, ' '));
    expect(sql).toHaveLength(2);
    expect(sql[0]).toMatch(/FROM auctions WHERE id = \?::uuid FOR UPDATE/);
    expect(sql[1]).toMatch(/FROM wallets WHERE user_id = \?::uuid FOR UPDATE/);
    expect(tx.$queryRaw.mock.calls[0][1]).toBe(AUCTION_ID);
    expect(tx.$queryRaw.mock.calls[1][1]).toBe(BIDDER_ID);

    const order = (fn: jest.Mock) => fn.mock.invocationCallOrder[0];
    expect(order(mockAssertBiddingOpen)).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[0]);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(order(tx.auction.findUnique));
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(order(tx.wallet.findUnique));
  });
});

describe('placeBid: anti-sniping', () => {
  it('extends the end by the auction’s minutes when a bid lands inside them', async () => {
    const endTime = new Date(Date.now() + 2 * MINUTE);
    const tx = setup({ auction: { autoExtendEnabled: true, autoExtendMinutes: 5, endTime } });
    await bid(10500);
    expect(tx.auction.update).toHaveBeenCalledWith({
      where: { id: AUCTION_ID },
      data: { endTime: new Date(endTime.getTime() + 5 * MINUTE) },
    });
  });

  it('leaves the end alone for earlier bids, or when extending is off', async () => {
    const early = setup({ auction: { autoExtendEnabled: true, autoExtendMinutes: 5, endTime: new Date(Date.now() + 10 * MINUTE) } });
    await bid(10500);
    expect(early.auction.update).toHaveBeenCalledTimes(1); // the price only

    const off = setup({ auction: { autoExtendEnabled: false, endTime: new Date(Date.now() + 2 * MINUTE) } });
    await bid(10500);
    expect(off.auction.update).toHaveBeenCalledTimes(1);
  });
});
