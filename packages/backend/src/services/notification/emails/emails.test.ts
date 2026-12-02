import { PREVIEWS, PREVIEW_NOW } from './previews';
import * as buyer from './buyer';
import * as seller from './seller';
import { links } from './links';
import { naira, timeRange, when, whenInline } from './layout';
import { MISSED } from './kit';
import { unsubscribeToken, unsubscribeUrl, verifyUnsubscribe } from './unsubscribe';

const BAD = /\bundefined\b|\bNaN\b|\[object Object\]|>null<|: null\b/;

describe('every email renders', () => {
  it('covers every email on the owner\'s board (16 buyer, 10 seller, 7 admin)', () => {
    const count = (g: string) => PREVIEWS.filter(p => p.group === g).length;
    expect(count('Buyer')).toBe(16);
    expect(count('Seller')).toBe(10);
    expect(count('Admin')).toBe(7);
    expect(new Set(PREVIEWS.map(p => p.name)).size).toBe(PREVIEWS.length);
  });

  it.each(PREVIEWS.map(p => [p.name, p] as const))('%s', (_name, p) => {
    const e = p.render();
    expect(e.subject.trim().length).toBeGreaterThan(5);
    expect(e.preheader.trim().length).toBeGreaterThan(5);
    // The subject is the page title; the preheader is the hidden inbox preview line.
    expect(e.html).toContain(`<title>`);
    expect(e.html).toMatch(/^<!DOCTYPE html>/);
    expect(e.html).toContain('Gadgets Bidding · 14 Ola-Ayeni Street, Computer Village, Ikeja, Lagos');
    expect(e.html).toContain('alt="Gadgets Bidding"');
    expect(e.html).not.toMatch(BAD);
    expect(e.text).not.toMatch(BAD);
    expect(e.subject).not.toMatch(BAD);
    expect(e.preheader).not.toMatch(BAD);
    // Plain-text version has the heading, the footer and every link spelled out.
    expect(e.text).toContain("We'll never ask for your password or card PIN by email.");
    for (const href of e.html.match(/href="([^"]+)"/g) ?? []) {
      const url = href.slice(6, -1).replace(/&amp;/g, '&');
      expect(e.text).toContain(url);
    }
    // Copy rules: no exclamation marks in headings or subjects, no GV- order numbers from the mock-ups.
    expect(e.subject).not.toContain('!');
    expect(e.html).not.toMatch(/<h1[^>]*>[^<]*!/);
    expect(e.html).not.toMatch(/GV-\d/);
    // One primary (filled blue) button at most.
    expect((e.html.match(/background:#4F7BFF;"><a /g) ?? []).length).toBeLessThanOrEqual(1);
  });
});

describe('real rules, not the mock-ups', () => {
  it('seller fee comes from the tiers: 5% at ₦865,000, flat ₦50,000 over ₦1m', () => {
    const base = { title: 'iPhone', orderNumber: 'GB-1', bidCount: 3, dropOffBy: PREVIEW_NOW, hubHours: 'Mon–Sat', now: PREVIEW_NOW };
    const mid = seller.soldEmail({ ...base, price: 865_000, fee: 43_250, payout: 821_750 }).html;
    expect(mid).toContain('Platform fee (5%)');
    expect(mid).toContain('−₦43,250');
    const big = seller.soldEmail({ ...base, price: 1_500_000, fee: 50_000, payout: 1_450_000 }).html;
    expect(big).toContain('Platform fee (flat ₦50,000)');
    const small = seller.soldEmail({ ...base, price: 80_000, fee: 6_400, payout: 73_600 }).html;
    expect(small).toContain('Platform fee (8%)');
  });

  it('missed-payment numbers match order.service', () => {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const order = require('../../order/order.service');
      expect(MISSED).toEqual({ limit: order.MISSED_PAYMENT_LIMIT, lookbackDays: order.MISSED_PAYMENT_LOOKBACK_DAYS, pauseDays: order.BIDDING_PAUSE_DAYS });
      expect(order.MISSED_PAYMENT_FEE).toBe(5_000);
    });
  });

  it('a won email says what a missed payment costs, and where an unpaid buy-now goes', () => {
    const base = { title: 'iPhone', orderNumber: 'GB-1', winningBid: 100_000, deliveryFee: 3_500, payBy: PREVIEW_NOW, now: PREVIEW_NOW };
    const auction = buyer.wonEmail({ ...base, unpaid: 'next_bidder' }).text;
    expect(auction).toContain('you lose your ₦1,000 commitment, pay a ₦5,000 fee before you can bid again');
    expect(auction).toContain("it's offered to the next bidder");
    const buyNow = buyer.wonEmail({ ...base, boughtNow: true, unpaid: 'seller' }).text;
    expect(buyNow).toContain('it goes back to the seller');
    expect(buyNow).toContain('Buy-now price');
  });

  it('a second-chance offer lasts as long as the offer row says (12 h), not 24', () => {
    const e = buyer.secondChanceEmail({ title: 'iPhone', yourBid: 845_000, offerEndsAt: new Date(PREVIEW_NOW.getTime() + 12 * 3_600_000), now: PREVIEW_NOW });
    expect(e.preheader).toContain('12 hours');
    expect(e.text).toContain('the offer ends in 12 hours');
  });

  it('bidding pause is a pause, not an account suspension', () => {
    const e = buyer.biddingPausedEmail({ missedOrders: ['GB-1', 'GB-2', 'GB-3'], pausedUntil: PREVIEW_NOW, feesDue: 10_000 });
    expect(e.subject).toContain('Bidding is paused');
    expect(e.text).not.toMatch(/suspend/i);
    expect(e.text).toContain('₦10,000');
  });

  it('hub storage and payout hold come from the seller policy', () => {
    const fail = seller.inspectionFailedEmail({ orderNumber: 'GB-1', title: 'Galaxy', found: 'Battery lower than listed' }).text;
    expect(fail).toContain('Free for 7 days');
    expect(fail).toContain('₦1,000 a day');
    const bounced = seller.payoutBouncedEmail({ amount: 1000, reference: 'PO-1' }).text;
    expect(bounced).toContain('pauses payouts for 7 days');
  });

  it('password reset is a code, not a link', () => {
    const e = buyer.passwordResetEmail({ email: 'a@b.co', code: '123456', minutes: 10 });
    expect(e.text).toContain('123456');
    expect(e.html).not.toContain('Choose a new password');
  });

  it('the on-the-way email never names the rider', () => {
    const e = buyer.onTheWayEmail({ title: 'MacBook', orderNumber: 'GB-1', checksPassed: 7, arriving: 'Today · 2:00–4:00 pm', address: '12 Oduduwa Crescent' });
    expect(e.text).not.toMatch(/Rider:/);
    expect(e.text).toContain('Passed all 7 hub checks');
  });
});

describe('safety', () => {
  it('escapes values put into templates', () => {
    const e = buyer.outbidEmail({
      auctionId: 'x',
      title: '<script>alert(1)</script>',
      endsAt: PREVIEW_NOW,
      highestBid: 10,
      nextBid: 20,
      unsubscribeUrl: null,
      now: PREVIEW_NOW,
    });
    expect(e.html).not.toContain('<script>');
    expect(e.html).toContain('&lt;script&gt;');
  });

  it('only Cloudinary photos become thumbnails', () => {
    const local = buyer.outbidEmail({ auctionId: 'x', title: 'T', imageUrl: 'http://localhost:3000/uploads/a.jpg', endsAt: PREVIEW_NOW, highestBid: 10, nextBid: 20, unsubscribeUrl: null, now: PREVIEW_NOW });
    expect(local.html).not.toContain('localhost:3000/uploads');
    const cloud = buyer.outbidEmail({ auctionId: 'x', title: 'T', imageUrl: 'https://res.cloudinary.com/acme/image/upload/v1/a.jpg', endsAt: PREVIEW_NOW, highestBid: 10, nextBid: 20, unsubscribeUrl: null, now: PREVIEW_NOW });
    expect(cloud.html).toContain('https://res.cloudinary.com/acme/image/upload/f_jpg,q_auto,c_fill,w_112,h_112/v1/a.jpg');
  });

  it('app links go through /open and only to paths the app knows', () => {
    expect(links.auction('8f0c2a52-1111-4222-8333-944455556666')).toMatch(/\/open\/auction\/8f0c2a52-1111-4222-8333-944455556666$/);
    expect(links.app('https://evil.example')).toMatch(/\/open$/);
    expect(links.app('auction/../../x')).toMatch(/\/open$/);
  });

  it('unsubscribe tokens verify for their own user only', () => {
    const id = '8f0c2a52-1111-4222-8333-944455556666';
    const other = '8f0c2a52-1111-4222-8333-944455556667';
    const t = unsubscribeToken(id);
    expect(verifyUnsubscribe(id, t)).toBe(true);
    expect(verifyUnsubscribe(other, t)).toBe(false);
    expect(verifyUnsubscribe(id, `${t.slice(0, -1)}x`)).toBe(false);
    expect(verifyUnsubscribe(id, undefined)).toBe(false);
    expect(verifyUnsubscribe('not-a-uuid', t)).toBe(false);
    expect(unsubscribeUrl(id)).toContain(`/email/unsubscribe?u=${id}&t=${t}`);
  });

  it('bid alerts carry one-click unsubscribe; account emails do not', () => {
    const bid = PREVIEWS.find(p => p.name === 'buyer-02-outbid')!.render();
    expect(bid.unsubscribeUrl).toBeTruthy();
    const account = PREVIEWS.find(p => p.name === 'buyer-01-confirm-email')!.render();
    expect(account.unsubscribeUrl).toBeUndefined();
    expect(account.html).not.toContain('Unsubscribe');
  });
});

describe('formats (Lagos time, guide formats)', () => {
  const now = new Date('2026-11-26T22:30:00Z'); // 11:30 pm Thu in Lagos
  it('today / tomorrow follow the Lagos day, not UTC', () => {
    expect(when(new Date('2026-11-26T22:45:00Z'), now)).toBe('Today · 11:45 pm');
    expect(when(new Date('2026-11-26T23:15:00Z'), now)).toBe('Tomorrow · 12:15 am');
    expect(whenInline(new Date('2026-11-27T20:12:00Z'), now)).toBe('tomorrow at 9:12 pm');
    expect(when(new Date('2026-11-29T20:00:00Z'), now)).toBe('Sun, Nov 29 · 9:00 pm');
  });
  it('money and time ranges', () => {
    expect(naira(1_284_800)).toBe('₦1,284,800');
    expect(naira(-75_200)).toBe('−₦75,200');
    expect(timeRange(new Date('2026-11-26T13:00:00Z'), new Date('2026-11-26T15:00:00Z'))).toBe('2:00–4:00 pm');
    expect(timeRange(new Date('2026-11-26T10:00:00Z'), new Date('2026-11-26T12:00:00Z'))).toBe('11:00 am–1:00 pm');
  });
});
