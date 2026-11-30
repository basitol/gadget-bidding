import {
  PAYOUT_HOLD_DAYS,
  firstPayoutFrom,
  lagosShortDate,
  lastPayoutTime,
  nextPayoutTime,
  pauseEndFor,
  pauseOf,
  pausedForSlot,
  sixPmLagos,
} from './payoutSchedule';

/** Times are written in UTC. Lagos is UTC+1 all year, so 6:00 pm Lagos is 17:00 UTC. */
const at = (iso: string) => new Date(iso);
const iso = (d: Date) => d.toISOString();
const DAY = 24 * 60 * 60 * 1000;

describe('sixPmLagos', () => {
  it('is 17:00 UTC on the Lagos calendar day', () => {
    expect(iso(sixPmLagos(at('2026-11-30T09:00:00Z')))).toBe('2026-11-30T17:00:00.000Z');
    expect(iso(sixPmLagos(at('2026-11-30T22:59:59Z')))).toBe('2026-11-30T17:00:00.000Z');
  });

  it('uses the Lagos date, not the UTC date, after Lagos midnight', () => {
    // 23:30 UTC on Nov 30 is 00:30 on Dec 1 in Lagos.
    expect(iso(sixPmLagos(at('2026-11-30T23:30:00Z')))).toBe('2026-12-01T17:00:00.000Z');
  });

  it('moves by whole days across month and year ends', () => {
    expect(iso(sixPmLagos(at('2026-12-31T12:00:00Z'), 1))).toBe('2027-01-01T17:00:00.000Z');
    expect(iso(sixPmLagos(at('2026-03-01T12:00:00Z'), -1))).toBe('2026-02-28T17:00:00.000Z');
  });
});

describe('lastPayoutTime: the run that is due now', () => {
  it('is today 6 pm from 6 pm exactly', () => {
    expect(iso(lastPayoutTime(at('2026-11-30T17:00:00.000Z')))).toBe('2026-11-30T17:00:00.000Z');
    expect(iso(lastPayoutTime(at('2026-11-30T20:00:00Z')))).toBe('2026-11-30T17:00:00.000Z');
  });

  it('is yesterday 6 pm until then', () => {
    expect(iso(lastPayoutTime(at('2026-11-30T16:59:59.999Z')))).toBe('2026-11-29T17:00:00.000Z');
    expect(iso(lastPayoutTime(at('2026-11-30T00:30:00Z')))).toBe('2026-11-29T17:00:00.000Z');
  });

  it('just after Lagos midnight is still the evening before', () => {
    expect(iso(lastPayoutTime(at('2026-11-30T23:30:00Z')))).toBe('2026-11-30T17:00:00.000Z');
  });

  it('stays the same through the whole window up to the next 6 pm (so every tick finds the same run)', () => {
    const slot = at('2026-11-30T17:00:00Z');
    for (const minutes of [0, 1, 60, 6 * 60, 23 * 60 + 59]) {
      expect(lastPayoutTime(new Date(slot.getTime() + minutes * 60_000)).getTime()).toBe(slot.getTime());
    }
    expect(lastPayoutTime(new Date(slot.getTime() + DAY)).getTime()).toBe(slot.getTime() + DAY);
  });
});

describe('nextPayoutTime', () => {
  it('is today 6 pm before 6 pm, else tomorrow', () => {
    expect(iso(nextPayoutTime(at('2026-11-30T16:59:59Z')))).toBe('2026-11-30T17:00:00.000Z');
    expect(iso(nextPayoutTime(at('2026-11-30T17:00:00Z')))).toBe('2026-12-01T17:00:00.000Z');
    expect(iso(nextPayoutTime(at('2026-11-30T23:30:00Z')))).toBe('2026-12-01T17:00:00.000Z');
  });
});

describe('firstPayoutFrom', () => {
  it('counts a 6 pm exactly as that run, a moment later as the next day', () => {
    expect(iso(firstPayoutFrom(at('2026-12-07T17:00:00.000Z')))).toBe('2026-12-07T17:00:00.000Z');
    expect(iso(firstPayoutFrom(at('2026-12-07T17:00:00.001Z')))).toBe('2026-12-08T17:00:00.000Z');
    expect(iso(firstPayoutFrom(at('2026-12-07T10:00:00Z')))).toBe('2026-12-07T17:00:00.000Z');
  });
});

describe('payout pause after the payout account changes', () => {
  it('lasts 7 days from the change', () => {
    expect(PAYOUT_HOLD_DAYS).toBe(7);
    expect(iso(pauseEndFor(at('2026-11-30T10:00:00Z')))).toBe('2026-12-07T10:00:00.000Z');
  });

  it('holds a run whose 6 pm is before the pause ends, not one at or after it', () => {
    const slot = at('2026-12-07T17:00:00Z');
    expect(pausedForSlot(new Date(slot.getTime() + 1), slot)).toBe(true);
    expect(pausedForSlot(slot, slot)).toBe(false);
    expect(pausedForSlot(new Date(slot.getTime() - 1), slot)).toBe(false);
    expect(pausedForSlot(null, slot)).toBe(false);
    expect(pausedForSlot(undefined, slot)).toBe(false);
  });

  it('pauseOf says when payouts resume: the first 6 pm after the pause ends', () => {
    const until = pauseEndFor(at('2026-11-30T10:00:00Z')); // Dec 7, 11:00 Lagos
    const during = pauseOf(until, at('2026-12-01T12:00:00Z'));
    expect(during && iso(during.until)).toBe('2026-12-07T10:00:00.000Z');
    expect(during && iso(during.resumesAt)).toBe('2026-12-07T17:00:00.000Z');
    // Dec 7 before 6 pm: the due run (Dec 6) is still inside the pause.
    expect(pauseOf(until, at('2026-12-07T16:59:00Z'))).not.toBeNull();
    // Dec 7 at 6 pm the run pays them: no longer paused.
    expect(pauseOf(until, at('2026-12-07T17:00:00Z'))).toBeNull();
    expect(pauseOf(null, at('2026-12-01T12:00:00Z'))).toBeNull();
  });

  it('agrees with the 6 pm run for a pause ending exactly at 6 pm', () => {
    const until = at('2026-12-07T17:00:00Z');
    expect(iso(firstPayoutFrom(until))).toBe('2026-12-07T17:00:00.000Z');
    expect(pausedForSlot(until, lastPayoutTime(until))).toBe(false);
  });
});

describe('lagosShortDate', () => {
  it('uses the Lagos calendar day', () => {
    expect(lagosShortDate(at('2026-11-30T23:30:00Z'))).toBe('Dec 1');
    expect(lagosShortDate(at('2026-11-30T22:59:00Z'))).toBe('Nov 30');
  });
});
