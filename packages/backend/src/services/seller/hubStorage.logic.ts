import { SELLER_POLICY } from '@gadget-bidding/shared';
import { lagosDayKey, lagosDaysBetween, startOfLagosDay } from '../admin/hubDesk.logic';

/**
 * Hub storage (owner's rule, 2026-12-02). An item waiting at the hub for its seller to collect is
 * free for the first 7 days, then ₦1,000 a day (a pending seller charge, taken off their payouts like
 * the rider charges). After 30 days uncollected our team may dispose of it. The seller is warned on
 * day 14 and day 25.
 *
 * Days are Lagos calendar days counted from the day the wait started (day 0). Days 1–7 are the
 * 7 free days, so the item is free until the end of day 7 ("After Wed 9 Dec, storage is ₦1,000 a
 * day" for a wait that started on Wed 2 Dec). Days 8 to 30 are charged, one charge per day; from
 * day 31 it may be disposed of. Pure, so it's unit-tested (hubStorage.logic.test.ts).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const STORAGE = {
  freeDays: SELLER_POLICY.freeCollectionDays,
  feePerDay: SELLER_POLICY.storageFeePerDay,
  disposeAfterDays: SELLER_POLICY.disposeAfterDays,
  warnOnDays: SELLER_POLICY.storageWarningDays,
} as const;

/** Lagos days since the wait started (0 on the day it started). */
export const storageDay = (start: Date, at: Date) => Math.max(0, lagosDaysBetween(start, at));

/** Midnight Lagos at the start of day `n` of the wait (Lagos has no DST, so days are 24 h). */
const midnightOf = (start: Date, n: number) => new Date(startOfLagosDay(start).getTime() + n * DAY);

/** The last moment of day `n` (23:59:59.999 Lagos). */
const endOf = (start: Date, n: number) => new Date(midnightOf(start, n + 1).getTime() - 1);

/** Free to collect until the end of this day (the last free day). */
export const freeUntil = (start: Date) => endOf(start, STORAGE.freeDays);

/** The first charged day starts here. */
export const chargedFrom = (start: Date) => midnightOf(start, STORAGE.freeDays + 1);

/** Our team may dispose of it after the end of this day (the last charged day). */
export const keptUntil = (start: Date) => endOf(start, STORAGE.disposeAfterDays);

/** It's been waiting longer than we keep things. */
export const mayDispose = (start: Date, now: Date) => storageDay(start, now) > STORAGE.disposeAfterDays;

export type ChargeDay = {
  /** Day of the wait (8…30). */
  day: number;
  /** "2026-12-10": the Lagos date it's for (seller_charges.storage_day). */
  date: string;
};

/** Every day charged by `now`: days 8 to 30 that have started. The job adds whichever are missing. */
export const chargeDays = (start: Date, now: Date): ChargeDay[] => {
  const last = Math.min(storageDay(start, now), STORAGE.disposeAfterDays);
  const out: ChargeDay[] = [];
  for (let n = STORAGE.freeDays + 1; n <= last; n++) out.push({ day: n, date: lagosDayKey(midnightOf(start, n)) });
  return out;
};

/** What storage comes to by `now` (₦1,000 for each charged day, at most 23 days). */
export const storageFee = (start: Date, now: Date) => chargeDays(start, now).length * STORAGE.feePerDay;

/**
 * The warning that's due by `now`, if any (14 or 25). Only the latest one: a job that was down on
 * day 14 and catches up on day 26 sends the day-25 warning, not both. None once it may be disposed of.
 */
export const warningDue = (start: Date, now: Date): number | null => {
  const day = storageDay(start, now);
  if (day > STORAGE.disposeAfterDays) return null;
  const due = [...STORAGE.warnOnDays].filter(d => d <= day).sort((a, b) => b - a)[0];
  return due ?? null;
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Thu 10 Dec" (Lagos), for charge reasons and messages. */
export const dayLabel = (d: Date) => {
  const l = new Date(d.getTime() + HOUR);
  return `${WEEKDAYS[l.getUTCDay()]} ${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]}`;
};

/** The charge's reason line on the payout statement: "Hub storage, Thu 10 Dec". */
export const chargeReason = (date: string) => `Hub storage, ${dayLabel(new Date(`${date}T12:00:00.000Z`))}`;

/* ---------------- When the wait started ---------------- */

/** What we know about an order to say whether it's waiting at the hub for its seller, and since when. */
export type StorageOrder = {
  paymentStatus: string | null;
  fulfillmentStatus: string | null;
  failedChoice: string | null;
  failedChoiceAt: Date | null;
  returnedToSellerAt: Date | null;
  /** When the order became refunded (the payment event), if it did. */
  refundedAt: Date | null;
  /** When it last arrived at the hub (the received_by_backoffice event). */
  receivedAt: Date | null;
  /** A buyer's return at the hub after a refund decision. */
  caseReturn: { method: string | null; atHubSince: Date | null; returnedAt: Date | null } | null;
};

/**
 * Since when the item has been waiting at the hub for its seller to collect, or null when it isn't:
 * - a buyer's return at the hub the seller is collecting (or hasn't said how yet): since it arrived;
 * - a failed check the seller chose to collect: since they chose;
 * - any other refunded order whose item is still at the hub (e.g. our team cancelled and refunded
 *   it): since it was refunded (or arrived, if that was later).
 * Items our rider is taking back to the seller ('deliver') don't wait for the seller.
 */
export const storageStart = (o: StorageOrder): Date | null => {
  if (o.caseReturn) {
    if (o.caseReturn.returnedAt || o.caseReturn.method === 'deliver') return null;
    return o.caseReturn.atHubSince;
  }
  if (o.returnedToSellerAt || o.fulfillmentStatus !== 'received_by_backoffice') return null;
  if (o.paymentStatus !== 'refunded') return null;
  if (o.failedChoice === 'deliver') return null;
  if (o.failedChoice === 'collect') return o.failedChoiceAt ?? o.refundedAt ?? o.receivedAt;
  const times = [o.refundedAt, o.receivedAt].filter((d): d is Date => !!d);
  return times.length ? new Date(Math.max(...times.map(d => d.getTime()))) : null;
};
