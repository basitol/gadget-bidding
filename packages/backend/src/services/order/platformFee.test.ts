/**
 * The platform fee the order takes off the seller's payout (createOrderFromAuction:
 * sellerPayout = price − platformFeeFor(price)). The bands live in @gadget-bidding/shared
 * (sellerPolicy.ts) so the app shows the same numbers the server charges.
 */
import { PLATFORM_FEE_TIERS, platformFeeFor, platformFeeLabel } from '@gadget-bidding/shared';

describe('platformFeeFor: fee by price band (seller agreement)', () => {
  it.each([
    // Up to ₦100,000: 8%
    [10_000, 800],
    [100_000, 8_000],
    // ₦100,001–₦500,000: 6%
    [100_001, 6_000],
    [250_000, 15_000],
    [500_000, 30_000],
    // ₦500,001–₦1,000,000: 5%
    [500_001, 25_000],
    [1_000_000, 50_000],
    // Over ₦1,000,000: flat ₦50,000
    [1_000_001, 50_000],
    [3_500_000, 50_000],
  ])('₦%p → ₦%p', (price, fee) => {
    expect(platformFeeFor(price)).toBe(fee);
  });

  it('is whole naira (rounded), never kobo', () => {
    // 8% of 12,345 is 987.6.
    expect(platformFeeFor(12_345)).toBe(988);
    for (const price of [1, 99, 12_345, 123_457, 654_321, 999_999]) {
      expect(Number.isInteger(platformFeeFor(price))).toBe(true);
    }
  });

  it('never leaves the seller a negative payout', () => {
    for (const price of [0, 1, 50, 99_999, 100_000, 500_001, 1_000_001, 5_000_000]) {
      const fee = platformFeeFor(price);
      expect(fee).toBeGreaterThanOrEqual(0);
      expect(price - fee).toBeGreaterThanOrEqual(0);
    }
  });

  it('charges nothing for nonsense prices', () => {
    expect(platformFeeFor(0)).toBe(0);
    expect(platformFeeFor(-5_000)).toBe(0);
    expect(platformFeeFor(Number.NaN)).toBe(0);
  });

  it('labels the band the way the app shows it', () => {
    expect(platformFeeLabel(80_000)).toBe('8%');
    expect(platformFeeLabel(300_000)).toBe('6%');
    expect(platformFeeLabel(800_000)).toBe('5%');
    expect(platformFeeLabel(2_000_000)).toMatch(/^flat ₦50,?000$/);
  });

  it('has four bands ending in the flat fee', () => {
    expect(PLATFORM_FEE_TIERS.map(t => t.upTo)).toEqual([100_000, 500_000, 1_000_000, null]);
  });
});
