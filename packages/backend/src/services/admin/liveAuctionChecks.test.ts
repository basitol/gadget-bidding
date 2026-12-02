/**
 * Live auctions (admin): auction phases, reserve state, the fair-bidding checks, and that the new
 * admin routes are mapped to the right permission areas (GET = view, POST = manage).
 */
import { ENDING_SOON_MS, auctionPhase, fairBiddingChecks, reserveState } from './liveAuctionChecks';
import { areasForRequest, levelNeeded } from './permissions';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const DAY = 86_400_000;

describe('auctionPhase', () => {
  it('splits active auctions into live and ending soon', () => {
    expect(auctionPhase('active', new Date(NOW + ENDING_SOON_MS + 1), NOW)).toBe('live');
    expect(auctionPhase('active', new Date(NOW + ENDING_SOON_MS), NOW)).toBe('ending_soon');
    expect(auctionPhase('active', new Date(NOW - 1000), NOW)).toBe('ending_soon'); // past its end, job not run yet
  });
  it('keeps the other statuses', () => {
    for (const s of ['paused', 'scheduled', 'cancelled'] as const) expect(auctionPhase(s, new Date(NOW), NOW)).toBe(s);
    expect(auctionPhase('ended', new Date(NOW), NOW)).toBe('ended');
    expect(auctionPhase(null, new Date(NOW), NOW)).toBe('ended');
  });
});

describe('reserveState', () => {
  it('is met once the highest bid reaches it', () => {
    expect(reserveState(780_000, 845_000, 23)).toBe('met');
    expect(reserveState(780_000, 780_000, 1)).toBe('met');
    expect(reserveState(780_000, 700_000, 4)).toBe('not_met');
  });
  it('is not met with no bids, even if the starting price is above it', () => {
    expect(reserveState(100_000, 150_000, 0)).toBe('not_met');
  });
  it('is null without a reserve', () => {
    expect(reserveState(null, 500_000, 3)).toBeNull();
    expect(reserveState(0, 500_000, 3)).toBeNull();
  });
});

describe('fairBiddingChecks', () => {
  const bidder = (id: string, over: Partial<Parameters<typeof fairBiddingChecks>[0]['bidders'][number]> = {}) => ({
    id,
    name: `Bidder ${id}`,
    created_at: new Date(NOW - 400 * DAY),
    shares_seller_device: false,
    other_seller_auctions: 0,
    ...over,
  });
  const byKey = (input: Parameters<typeof fairBiddingChecks>[0]) =>
    Object.fromEntries(fairBiddingChecks({ now: NOW, ...input }).map(c => [c.key, c]));

  it('passes ordinary bidding', () => {
    const c = byKey({ bidders: [bidder('a'), bidder('b')], seller_has_device: true });
    expect(c.same_device).toMatchObject({ tone: 'ok', result: 'None found' });
    expect(c.new_accounts).toMatchObject({ tone: 'ok', result: 'None' });
    expect(c.repeat_bidders).toMatchObject({ tone: 'ok', result: 'Normal' });
  });

  it('flags a bidder on the seller’s saved device, with their name', () => {
    const c = byKey({ bidders: [bidder('a', { shares_seller_device: true }), bidder('b')], seller_has_device: true });
    expect(c.same_device).toMatchObject({ tone: 'problem', result: '1 · Bidder a', people: [{ id: 'a', name: 'Bidder a' }] });
  });

  it('can’t check devices when the seller has none saved', () => {
    const c = byKey({ bidders: [bidder('a', { shares_seller_device: true })], seller_has_device: false });
    expect(c.same_device).toMatchObject({ tone: 'not_run', result: 'Seller has no saved device', people: [] });
  });

  it('flags accounts under 7 days old', () => {
    const c = byKey({
      bidders: [bidder('a', { created_at: new Date(NOW - 2 * DAY) }), bidder('b', { created_at: new Date(NOW - 8 * DAY) })],
      seller_has_device: false,
    });
    expect(c.new_accounts).toMatchObject({ tone: 'look', result: '1 · Bidder a' });
  });

  it('flags bidders who keep bidding on this seller’s items, and shortens long name lists', () => {
    const c = byKey({
      bidders: ['a', 'b', 'c', 'd'].map(id => bidder(id, { other_seller_auctions: 3 })),
      seller_has_device: false,
    });
    expect(c.repeat_bidders).toMatchObject({ tone: 'look', result: '4 · Bidder a, Bidder b and 2 more' });
    expect(byKey({ bidders: [bidder('a', { other_seller_auctions: 2 })], seller_has_device: false }).repeat_bidders.tone).toBe('ok');
  });

  it('flags a bidder using the seller’s saved card, and says when the seller has none', () => {
    const c = byKey({
      bidders: [bidder('a', { shares_seller_card: true }), bidder('b')],
      seller_has_device: false,
      seller_has_card: true,
    });
    expect(c.same_card).toMatchObject({ tone: 'problem', result: '1 · Bidder a', people: [{ id: 'a', name: 'Bidder a' }] });
    expect(byKey({ bidders: [bidder('a')], seller_has_device: false, seller_has_card: true }).same_card).toMatchObject({
      tone: 'ok',
      result: 'None found',
    });
    expect(byKey({ bidders: [bidder('a', { shares_seller_card: true })], seller_has_device: false }).same_card).toMatchObject({
      tone: 'not_run',
      result: 'Seller has no saved card',
    });
  });

  it('asks for a look at bidders who share a phone, card or number with each other', () => {
    const c = byKey({
      bidders: [bidder('a', { linked_bidders: 1 }), bidder('b', { linked_bidders: 1 }), bidder('c')],
      seller_has_device: false,
    });
    expect(c.linked_bidders).toMatchObject({ tone: 'look', result: '2 · Bidder a, Bidder b' });
    expect(byKey({ bidders: [bidder('a')], seller_has_device: false }).linked_bidders).toMatchObject({ tone: 'ok' });
  });

  it('never invents a clock-extension count', () => {
    expect(byKey({ bidders: [], seller_has_device: false }).clock_extensions).toMatchObject({
      tone: 'not_run',
      result: 'Not recorded yet',
    });
  });
});

describe('permissions for the new admin pages', () => {
  it('maps listing review to Listings and live auctions to Auctions', () => {
    expect(areasForRequest('GET', '/api/v1/admin/listing-review?status=pending')).toEqual(['listings']);
    expect(areasForRequest('POST', '/api/v1/admin/listing-review/abc/request-changes')).toEqual(['listings']);
    expect(areasForRequest('POST', '/api/v1/admin/listing-review/abc/turn-down')).toEqual(['listings']);
    expect(areasForRequest('GET', '/api/v1/admin/live-auctions/abc/bids?page=2')).toEqual(['auctions']);
    expect(areasForRequest('GET', '/api/v1/admin/live-auctions/activity')).toEqual(['auctions']);
  });
  it('reading needs view, deciding needs manage', () => {
    expect(levelNeeded('GET')).toBe('view');
    expect(levelNeeded('POST')).toBe('manage');
  });
});
