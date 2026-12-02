/**
 * Our team's review targets (owner, 2026-12-02) and what's late against them. Pure: no database,
 * unit-tested in reviewTargets.test.ts. The services count with the cut-offs below and return
 * due_at / overdue, so the dashboard never works the rules out for itself.
 *
 * Each clock starts when the item came to us:
 *   kyb      seller checks: the application was sent (or the fix, or a second review was asked for)
 *   listing  listing review: the listing was sent for review (gadgets.updated_at while pending)
 *   hub      hub check: the item was checked in at the hub (or a second check was asked for)
 *   dispute  case decision: the buyer opened the case
 */

const HOUR = 3_600_000;

export type ReviewQueue = 'kyb' | 'listing' | 'hub' | 'dispute';
export const REVIEW_QUEUES: ReviewQueue[] = [
  'kyb',
  'listing',
  'hub',
  'dispute',
];

/** How long each queue should take, in hours. */
export const REVIEW_TARGET_HOURS: Record<ReviewQueue, number> = {
  kyb: 24,
  listing: 24,
  hub: 8,
  dispute: 48,
};

/** "Due in 2h" turns amber this close to the target (same as the dashboard's dueLabel). */
export const DUE_SOON_HOURS = 3;

export const REVIEW_QUEUE_INFO: Record<
  ReviewQueue,
  { label: string; event: string; route: string }
> = {
  kyb: {
    label: 'Seller checks',
    event: 'the application is sent',
    route: '/sellers/applications',
  },
  listing: {
    label: 'Listing review',
    event: 'the listing is sent',
    route: '/gadgets',
  },
  hub: {
    label: 'Hub check',
    event: 'it’s checked in at the hub',
    route: '/backoffice/queue',
  },
  dispute: {
    label: 'Case decision',
    event: 'the buyer opens the case',
    route: '/disputes',
  },
};

type When = Date | string | null | undefined;

const toDate = (v: When): Date | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "24 hours", "8 hours". */
export const targetLabel = (queue: ReviewQueue) => {
  const h = REVIEW_TARGET_HOURS[queue];
  return `${h} ${h === 1 ? 'hour' : 'hours'}`;
};

/** When an item that came in at `from` should be done by (null when we don't know when it came in). */
export const reviewDueAt = (queue: ReviewQueue, from: When): Date | null => {
  const d = toDate(from);
  return d ? new Date(d.getTime() + REVIEW_TARGET_HOURS[queue] * HOUR) : null;
};

/** Items that came in before this time are overdue at `now`. */
export const overdueBefore = (queue: ReviewQueue, now: Date = new Date()) =>
  new Date(now.getTime() - REVIEW_TARGET_HOURS[queue] * HOUR);

/** Items that came in before this time (and not before overdueBefore) are due within DUE_SOON_HOURS. */
export const dueSoonBefore = (queue: ReviewQueue, now: Date = new Date()) =>
  new Date(
    now.getTime() -
      Math.max(0, REVIEW_TARGET_HOURS[queue] - DUE_SOON_HOURS) * HOUR
  );

export type ReviewTiming = {
  /** Done by this time. */
  due_at: string | null;
  /** Past its target now. */
  overdue: boolean;
  /** Not late yet, but due within DUE_SOON_HOURS. */
  due_soon: boolean;
};

/** One waiting item against its target. */
export const reviewTiming = (
  queue: ReviewQueue,
  from: When,
  now: Date = new Date()
): ReviewTiming => {
  const due = reviewDueAt(queue, from);
  if (!due) return { due_at: null, overdue: false, due_soon: false };
  const left = due.getTime() - now.getTime();
  return {
    due_at: due.toISOString(),
    overdue: left < 0,
    due_soon: left >= 0 && left < DUE_SOON_HOURS * HOUR,
  };
};

/** "2 overdue", "1 due soon", "On time", "Nothing waiting" — the short state of a queue. */
export const queueState = (
  s: Pick<ReviewQueueSummary, 'waiting' | 'overdue' | 'due_soon'>
) =>
  s.overdue > 0
    ? { label: `${s.overdue} overdue`, tone: 'danger' as const }
    : s.due_soon > 0
      ? { label: `${s.due_soon} due soon`, tone: 'warn' as const }
      : s.waiting > 0
        ? { label: 'On time', tone: 'ok' as const }
        : { label: 'Nothing waiting', tone: 'neutral' as const };

export type ReviewQueueSummary = {
  queue: ReviewQueue;
  label: string;
  target_hours: number;
  /** "24 hours after the application is sent" */
  target_text: string;
  route: string;
  waiting: number;
  overdue: number;
  due_soon: number;
  /** When the longest-waiting item is (or was) due. */
  oldest_due_at: string | null;
  /** The short state shown on the queue ("2 overdue"). */
  state: { label: string; tone: 'danger' | 'warn' | 'ok' | 'neutral' };
};

/** A queue's numbers from counts made with overdueBefore / dueSoonBefore (and its oldest item's start). */
export const queueSummary = (
  queue: ReviewQueue,
  counts: {
    waiting: number;
    overdue: number;
    due_soon: number;
    oldest_from: When;
  }
): ReviewQueueSummary => {
  const waiting = Math.max(0, counts.waiting);
  const overdue = Math.max(0, Math.min(counts.overdue, waiting));
  const dueSoon = Math.max(0, Math.min(counts.due_soon, waiting - overdue));
  return {
    queue,
    label: REVIEW_QUEUE_INFO[queue].label,
    target_hours: REVIEW_TARGET_HOURS[queue],
    target_text: `${targetLabel(queue)} after ${REVIEW_QUEUE_INFO[queue].event}`,
    route: REVIEW_QUEUE_INFO[queue].route,
    waiting,
    overdue,
    due_soon: dueSoon,
    oldest_due_at: waiting
      ? (reviewDueAt(queue, counts.oldest_from)?.toISOString() ?? null)
      : null,
    state: queueState({ waiting, overdue, due_soon: dueSoon }),
  };
};

/** The same summary worked out from each waiting item's start time (lists already in memory). */
export const summarizeQueue = (
  queue: ReviewQueue,
  froms: When[],
  now: Date = new Date()
): ReviewQueueSummary => {
  const times = froms.map(toDate).filter((d): d is Date => !!d);
  const timings = times.map(d => reviewTiming(queue, d, now));
  const oldest = times.length
    ? new Date(Math.min(...times.map(d => d.getTime())))
    : null;
  return queueSummary(queue, {
    waiting: froms.length,
    overdue: timings.filter(t => t.overdue).length,
    due_soon: timings.filter(t => t.due_soon).length,
    oldest_from: oldest,
  });
};

/**
 * When an order at the hub started waiting for its check, or null when it isn't waiting (not at
 * the hub, not paid, or already checked). A second check asked for after the first restarts the
 * clock from the ask. Same rule as the hub count in overview.service (REVIEW_WAITING.hub).
 */
export const hubCheckWaitingSince = (o: {
  fulfillmentStatus: string | null;
  paymentStatus: string | null;
  inspection: unknown;
  secondCheckAt: Date | null;
  /** The latest received_by_backoffice event. */
  checkedInAt: Date | null;
  updatedAt?: Date | null;
}): Date | null => {
  if (o.fulfillmentStatus !== 'received_by_backoffice') return null;
  if (o.paymentStatus !== 'paid') return null;
  if (!o.inspection) return o.checkedInAt ?? o.updatedAt ?? null;
  const checkedAt =
    typeof o.inspection === 'object'
      ? toDate((o.inspection as { at?: string }).at)
      : null;
  const second = o.secondCheckAt;
  if (second && checkedAt && checkedAt.getTime() <= second.getTime()) {
    return second;
  }
  return null;
};
