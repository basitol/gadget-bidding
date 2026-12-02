import { SELLER_POLICY } from '@gadget-bidding/shared';
import { REVIEW_TARGET_HOURS } from './reviewTargets';

/**
 * Pure rules for the Disputes desk: which tab a case sits in, its chip, and when it's due.
 * Unit-tested in caseDesk.logic.test.ts.
 */

const HOUR = 3_600_000;
export const IN_REVIEW = ['open', 'investigating'];
/** Our target for a decision: REVIEW_TARGET_HOURS.dispute (48 hours after the case is opened). */
export const DECISION_TARGET_HOURS = REVIEW_TARGET_HOURS.dispute;

export type CaseTab = 'open' | 'waiting' | 'resolved';

type CaseState = {
  status: string | null;
  createdAt: Date | null;
  sellerRepliedAt: Date | null;
  sellerAcceptedAt: Date | null;
};

/** The seller's 48 hours to give their side end at this time. */
export const sellerReplyBy = (createdAt: Date | null) =>
  new Date((createdAt ?? new Date(0)).getTime() + SELLER_POLICY.caseReplyHours * HOUR);

/**
 * Waiting on seller: in review, the seller hasn't replied or accepted, and their 48 hours aren't up.
 * Open: in review and waiting for our decision. Resolved: decided or closed.
 */
export const caseTab = (d: CaseState, now: Date): CaseTab => {
  if (!IN_REVIEW.includes(d.status ?? '')) return 'resolved';
  if (!d.sellerRepliedAt && !d.sellerAcceptedAt && sellerReplyBy(d.createdAt).getTime() > now.getTime()) return 'waiting';
  return 'open';
};

/** When a decision is due (48 hours after it was reported). */
export const decisionDueAt = (createdAt: Date | null) =>
  new Date((createdAt ?? new Date(0)).getTime() + DECISION_TARGET_HOURS * HOUR);

export type ChipTone = 'info' | 'ok' | 'warn' | 'danger' | 'neutral' | 'violet';

/** The status chip on a case (list and header). */
export const caseChip = (
  d: CaseState & {
    outcome: string | null;
    secondReviewRequestedAt: Date | null;
    sellerSecondReviewRequestedAt: Date | null;
    returnStatus: string | null;
  },
  now: Date
): { label: string; tone: ChipTone } => {
  const tab = caseTab(d, now);
  if (tab === 'waiting') return { label: 'Waiting on seller', tone: 'warn' };
  if (tab === 'open') {
    if (d.sellerSecondReviewRequestedAt && d.outcome === 'refund') return { label: 'Seller asked again', tone: 'info' };
    if (d.secondReviewRequestedAt && d.outcome === 'not_upheld') return { label: 'Buyer asked again', tone: 'info' };
    return { label: 'Open', tone: 'danger' };
  }
  if (d.status === 'closed') return { label: 'Closed', tone: 'neutral' };
  if (d.outcome === 'refund') {
    return d.returnStatus === 'refunded' ? { label: 'Refunded', tone: 'violet' } : { label: 'Refund decided', tone: 'violet' };
  }
  if (d.outcome === 'not_upheld') return { label: 'Released to seller', tone: 'ok' };
  return { label: 'Resolved', tone: 'ok' };
};
