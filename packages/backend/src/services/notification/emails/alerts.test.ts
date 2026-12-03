const mockPrisma = {
  auction: { findUnique: jest.fn() },
  bid: { findFirst: jest.fn(), aggregate: jest.fn() },
  order: { findUnique: jest.fn() },
};
jest.mock('../../../config/prisma', () => ({ __esModule: true, default: mockPrisma, prisma: mockPrisma }));

import { buildAlertEmail } from './alerts';

const ME = '8f0c2a52-1111-4222-8333-944455556666';
const OTHER = '8f0c2a52-1111-4222-8333-944455556667';
const NOW = new Date('2026-11-26T19:00:00Z');
const auction = {
  currentPrice: 865_000,
  bidIncrement: 5_000,
  endTime: new Date('2026-11-26T20:00:00Z'),
  totalBids: 24,
  autoExtendEnabled: true,
  autoExtendMinutes: 2,
  gadget: { title: 'iPhone 15 Pro · 256 GB', images: [], condition: 'excellent' },
};
const ctx = (over: Partial<Parameters<typeof buildAlertEmail>[0]> = {}) => ({
  userId: ME,
  role: 'bidder',
  type: 'auction_ending_soon',
  title: 'Ending soon',
  message: 'iPhone 15 Pro ends in about an hour.',
  data: { auctionId: 'a-1', reminder: '1h' },
  now: NOW,
  ...over,
});

beforeEach(() => {
  mockPrisma.auction.findUnique.mockResolvedValue(auction);
  mockPrisma.bid.findFirst.mockResolvedValue({ bidderId: OTHER });
  mockPrisma.bid.aggregate.mockResolvedValue({ _max: { amount: 845_000 } });
});

describe('ending soon: one email, an hour before, only to bidders who are not winning', () => {
  it('a bidder who is outbid gets "1 hour left"', async () => {
    const e = await buildAlertEmail(ctx());
    expect(e?.subject).toBe("Ends in 1 hour: iPhone 15 Pro · 256 GB — you're outbid");
    expect(e?.text).toContain('Your top bid: ₦845,000');
    expect(e?.text).toContain('Next bid at least: ₦870,000');
    expect(e?.text).toContain('A bid in the last 2 minutes moves the end to 2 minutes after it.');
    expect(e?.unsubscribeUrl).toContain('/email/unsubscribe?u=');
  });

  it('the winning bidder gets no email', async () => {
    mockPrisma.bid.findFirst.mockResolvedValue({ bidderId: ME });
    expect(await buildAlertEmail(ctx())).toBeNull();
  });

  it('a watcher who never bid gets no email', async () => {
    mockPrisma.bid.aggregate.mockResolvedValue({ _max: { amount: null } });
    expect(await buildAlertEmail(ctx())).toBeNull();
  });

  it('the 15-minute reminder sends no email', async () => {
    expect(await buildAlertEmail(ctx({ data: { auctionId: 'a-1', reminder: '15m' } }))).toBeNull();
  });
});

describe('outbid', () => {
  it('shows their own last bid struck through and the next minimum', async () => {
    mockPrisma.bid.aggregate.mockResolvedValue({ _max: { amount: 850_000 } });
    const e = await buildAlertEmail(
      ctx({ type: 'outbid', title: "You've been outbid", data: { auctionId: 'a-1', newHighestBid: 865_000, nextBid: 870_000 } })
    );
    expect(e?.subject).toBe("You've been outbid on iPhone 15 Pro · 256 GB");
    expect(e?.text).toContain('Your bid: ₦850,000 (was)');
    expect(e?.text).toContain('Grade A · ends in 1 hour');
    expect(e?.html).toContain('Bid ₦870,000');
  });
});

describe('fallbacks', () => {
  it('an alert without a design gets its own words in the layout', async () => {
    const e = await buildAlertEmail(
      ctx({ type: 'auction_lost', title: "You didn't win this one", message: 'AirPods Max sold to another bidder.', data: { auctionId: 'a-1' } })
    );
    expect(e?.subject).toBe("You didn't win this one");
    expect(e?.text).toContain('AirPods Max sold to another bidder.');
    expect(e?.html).toContain('View auction');
  });

  it('a designed email that fails to load sends the plain one instead', async () => {
    mockPrisma.order.findUnique.mockRejectedValue(new Error('db down'));
    const e = await buildAlertEmail(
      ctx({ type: 'payment_reminder', title: 'Time to pay for iPhone', message: 'You have about 2 hours to pay.', data: { orderId: 'o-1', orderNumber: 'GB-1' } })
    );
    expect(e?.subject).toBe('Time to pay for iPhone');
    expect(e?.html).toContain('Order GB-1');
  });

  it("a seller's sold alert without kind 'sold' falls back too", async () => {
    const e = await buildAlertEmail(ctx({ role: 'seller', type: 'payment_received', title: 'Paid', message: 'The buyer paid.', data: {} }));
    expect(e?.subject).toBe('Paid');
  });
});
