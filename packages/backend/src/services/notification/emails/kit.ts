/**
 * Everything a template needs: the layout pieces plus the rule numbers the copy quotes.
 * Templates import from here only (no services, no database), so they stay pure.
 */
import {
  BID_COMMITMENT_AMOUNT,
  BID_DEFAULT_PENALTY_AMOUNT,
  PLATFORM_FEE_TIERS,
  SELLER_POLICY,
  platformFeeFor,
  platformFeeLabel,
} from '@gadget-bidding/shared';

export * from './layout';

/** ₦1,000 held on a first bid; kept when a winner doesn't pay. */
export const BID_COMMITMENT = BID_COMMITMENT_AMOUNT;
/** ₦5,000 per missed payment, paid before bidding again. */
export const MISSED_PAYMENT_FEE = BID_DEFAULT_PENALTY_AMOUNT;
/**
 * Same numbers as order.service (MISSED_PAYMENT_LIMIT / _LOOKBACK_DAYS / BIDDING_PAUSE_DAYS);
 * emails.test.ts fails if they drift.
 */
export const MISSED = { limit: 3, lookbackDays: 90, pauseDays: 30 } as const;

export { PLATFORM_FEE_TIERS, SELLER_POLICY, platformFeeFor, platformFeeLabel };
