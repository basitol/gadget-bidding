import {
  DUE_SOON_HOURS,
  REVIEW_TARGET_HOURS,
  dueSoonBefore,
  hubCheckWaitingSince,
  overdueBefore,
  queueState,
  queueSummary,
  reviewDueAt,
  reviewTiming,
  summarizeQueue,
  targetLabel,
} from './reviewTargets';
import { REVIEW_TARGET_HOURS as FROM_OVERVIEW } from './overview.service';
import { DECISION_TARGET_HOURS } from './caseDesk.logic';

const at = (iso: string) => new Date(iso);
const NOW = at('2026-12-02T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe('review targets', () => {
  it('are the owner’s numbers, in one place', () => {
    expect(REVIEW_TARGET_HOURS).toEqual({ kyb: 24, listing: 24, hub: 8, dispute: 48 });
    expect(FROM_OVERVIEW).toBe(REVIEW_TARGET_HOURS);
    expect(DECISION_TARGET_HOURS).toBe(48);
    expect(targetLabel('hub')).toBe('8 hours');
  });

  it('due time is the start plus the target', () => {
    expect(reviewDueAt('hub', at('2026-12-02T09:00:00.000Z'))?.toISOString()).toBe('2026-12-02T17:00:00.000Z');
    expect(reviewDueAt('kyb', '2026-12-01T10:30:00.000Z')?.toISOString()).toBe('2026-12-02T10:30:00.000Z');
    expect(reviewDueAt('dispute', at('2026-12-01T10:00:00.000Z'))?.toISOString()).toBe('2026-12-03T10:00:00.000Z');
    expect(reviewDueAt('listing', null)).toBeNull();
    expect(reviewDueAt('listing', 'not a date')).toBeNull();
  });

  describe('one item', () => {
    it('on time, due soon, exactly due, overdue', () => {
      expect(reviewTiming('hub', hoursAgo(1), NOW)).toEqual({
        due_at: hoursAgo(1 - 8).toISOString(),
        overdue: false,
        due_soon: false,
      });
      expect(reviewTiming('hub', hoursAgo(6), NOW)).toMatchObject({ overdue: false, due_soon: true });
      // At the due time itself: not late yet.
      expect(reviewTiming('hub', hoursAgo(8), NOW)).toMatchObject({ overdue: false, due_soon: true });
      expect(reviewTiming('hub', new Date(hoursAgo(8).getTime() - 1), NOW)).toMatchObject({ overdue: true, due_soon: false });
      expect(reviewTiming('listing', hoursAgo(30), NOW)).toMatchObject({ overdue: true, due_soon: false });
    });

    it('an unknown start is never late', () => {
      expect(reviewTiming('kyb', null, NOW)).toEqual({ due_at: null, overdue: false, due_soon: false });
    });
  });

  describe('cut-offs for counting in the database', () => {
    it('overdue: came in more than the target ago', () => {
      expect(overdueBefore('hub', NOW).toISOString()).toBe(hoursAgo(8).toISOString());
      expect(overdueBefore('dispute', NOW).toISOString()).toBe(hoursAgo(48).toISOString());
    });

    it('due soon: within DUE_SOON_HOURS of the target', () => {
      expect(DUE_SOON_HOURS).toBe(3);
      expect(dueSoonBefore('hub', NOW).toISOString()).toBe(hoursAgo(5).toISOString());
      expect(dueSoonBefore('kyb', NOW).toISOString()).toBe(hoursAgo(21).toISOString());
    });

    it('agree with reviewTiming', () => {
      for (const h of [0, 4.9, 5.1, 7.9, 8.1, 20]) {
        const from = hoursAgo(h);
        const t = reviewTiming('hub', from, NOW);
        expect(t.overdue).toBe(from < overdueBefore('hub', NOW));
        expect(t.due_soon).toBe(from >= overdueBefore('hub', NOW) && from < dueSoonBefore('hub', NOW));
      }
    });
  });

  describe('a queue', () => {
    it('counts overdue and due soon from start times', () => {
      const s = summarizeQueue('hub', [hoursAgo(1), hoursAgo(6), hoursAgo(9), hoursAgo(30), null], NOW);
      expect(s).toMatchObject({
        queue: 'hub',
        label: 'Hub check',
        target_hours: 8,
        target_text: '8 hours after it’s checked in at the hub',
        waiting: 5,
        overdue: 2,
        due_soon: 1,
        oldest_due_at: hoursAgo(22).toISOString(),
        state: { label: '2 overdue', tone: 'danger' },
      });
    });

    it('nothing waiting has no oldest and says so', () => {
      expect(summarizeQueue('dispute', [], NOW)).toMatchObject({
        waiting: 0,
        overdue: 0,
        due_soon: 0,
        oldest_due_at: null,
        state: { label: 'Nothing waiting', tone: 'neutral' },
      });
    });

    it('keeps database counts consistent', () => {
      // A count can't say more are late than are waiting.
      expect(queueSummary('kyb', { waiting: 2, overdue: 5, due_soon: 3, oldest_from: hoursAgo(40) })).toMatchObject({
        waiting: 2,
        overdue: 2,
        due_soon: 0,
        oldest_due_at: hoursAgo(16).toISOString(),
      });
      expect(queueSummary('listing', { waiting: 0, overdue: 0, due_soon: 0, oldest_from: hoursAgo(3) }).oldest_due_at).toBeNull();
    });

    it('hub check: waits from check-in, or from a second check asked for', () => {
      const checkedIn = hoursAgo(10);
      const base = {
        fulfillmentStatus: 'received_by_backoffice',
        paymentStatus: 'paid',
        inspection: null as unknown,
        secondCheckAt: null as Date | null,
        checkedInAt: checkedIn,
      };
      expect(hubCheckWaitingSince(base)).toBe(checkedIn);
      // Checked: nothing to wait for.
      const checked = { at: hoursAgo(9).toISOString(), passed: 5, total: 7 };
      expect(hubCheckWaitingSince({ ...base, inspection: checked })).toBeNull();
      // The seller asked for a second check after it failed: the clock starts at the ask.
      expect(hubCheckWaitingSince({ ...base, inspection: checked, secondCheckAt: hoursAgo(2) })).toEqual(hoursAgo(2));
      // ...and stops once the second check is recorded.
      expect(
        hubCheckWaitingSince({ ...base, inspection: { ...checked, at: hoursAgo(1).toISOString() }, secondCheckAt: hoursAgo(2) })
      ).toBeNull();
      // Not at the hub, or refunded: not in the hub check queue.
      expect(hubCheckWaitingSince({ ...base, fulfillmentStatus: 'shipped' })).toBeNull();
      expect(hubCheckWaitingSince({ ...base, paymentStatus: 'refunded' })).toBeNull();
      expect(reviewTiming('hub', hubCheckWaitingSince(base), NOW)).toMatchObject({ overdue: true });
    });

    it('states', () => {
      expect(queueState({ waiting: 3, overdue: 0, due_soon: 1 })).toEqual({ label: '1 due soon', tone: 'warn' });
      expect(queueState({ waiting: 3, overdue: 0, due_soon: 0 })).toEqual({ label: 'On time', tone: 'ok' });
    });
  });
});
