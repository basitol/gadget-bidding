import {
  STORAGE,
  chargeDays,
  chargeReason,
  chargedFrom,
  dayLabel,
  freeUntil,
  keptUntil,
  mayDispose,
  storageDay,
  storageFee,
  storageStart,
  warningDue,
  StorageOrder,
} from './hubStorage.logic';

/** A Lagos wall-clock time (UTC+1) as a Date. */
const lagos = (iso: string) => new Date(`${iso}+01:00`);

// The seller chose "collect" on Wed 2 Dec at 3 pm Lagos.
const START = lagos('2026-12-02T15:00:00');

describe('the rule', () => {
  it('matches the seller agreement: 7 free days, ₦1,000 a day, 30 days, warnings on 14 and 25', () => {
    expect(STORAGE).toEqual({ freeDays: 7, feePerDay: 1000, disposeAfterDays: 30, warnOnDays: [14, 25] });
  });
});

describe('storage days', () => {
  it('counts Lagos calendar days from the day the wait started', () => {
    expect(storageDay(START, lagos('2026-12-02T23:59:00'))).toBe(0);
    expect(storageDay(START, lagos('2026-12-03T00:00:00'))).toBe(1);
    expect(storageDay(START, lagos('2026-12-09T22:00:00'))).toBe(7);
    expect(storageDay(START, lagos('2026-12-10T00:30:00'))).toBe(8);
    // 11:30 pm UTC on the 9th is already the 10th in Lagos.
    expect(storageDay(START, new Date('2026-12-09T23:30:00Z'))).toBe(8);
  });

  it('free until the end of Wed 9 Dec, charged from Thu 10 Dec (what the app says)', () => {
    expect(freeUntil(START).toISOString()).toBe(lagos('2026-12-09T23:59:59.999').toISOString());
    expect(dayLabel(freeUntil(START))).toBe('Wed 9 Dec');
    expect(chargedFrom(START).toISOString()).toBe(lagos('2026-12-10T00:00:00').toISOString());
    expect(dayLabel(chargedFrom(START))).toBe('Thu 10 Dec');
  });

  it('kept until the end of day 30, then it may be disposed of', () => {
    expect(dayLabel(keptUntil(START))).toBe('Fri 1 Jan');
    expect(mayDispose(START, lagos('2027-01-01T23:00:00'))).toBe(false);
    expect(mayDispose(START, lagos('2027-01-02T00:00:00'))).toBe(true);
  });
});

describe('what is charged', () => {
  it('nothing in the free days', () => {
    expect(chargeDays(START, START)).toEqual([]);
    expect(chargeDays(START, lagos('2026-12-09T23:59:00'))).toEqual([]);
    expect(storageFee(START, lagos('2026-12-09T23:59:00'))).toBe(0);
  });

  it('₦1,000 for each day from day 8, one per Lagos date', () => {
    expect(chargeDays(START, lagos('2026-12-10T08:00:00'))).toEqual([{ day: 8, date: '2026-12-10' }]);
    expect(chargeDays(START, lagos('2026-12-12T08:00:00'))).toEqual([
      { day: 8, date: '2026-12-10' },
      { day: 9, date: '2026-12-11' },
      { day: 10, date: '2026-12-12' },
    ]);
    expect(storageFee(START, lagos('2026-12-12T08:00:00'))).toBe(3000);
  });

  it('a job that runs many times a day asks for the same days (the charge per day is unique)', () => {
    const morning = chargeDays(START, lagos('2026-12-16T00:05:00'));
    const evening = chargeDays(START, lagos('2026-12-16T23:55:00'));
    expect(evening).toEqual(morning);
  });

  it('a job that was down catches up on every missed day', () => {
    expect(chargeDays(START, lagos('2026-12-20T10:00:00')).map(d => d.day)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  });

  it('stops at day 30: at most 23 days, ₦23,000', () => {
    const late = lagos('2027-03-01T10:00:00');
    const days = chargeDays(START, late);
    expect(days[0]).toEqual({ day: 8, date: '2026-12-10' });
    expect(days[days.length - 1]).toEqual({ day: 30, date: '2027-01-01' });
    expect(days).toHaveLength(23);
    expect(storageFee(START, late)).toBe(23_000);
  });

  it('the payout statement line', () => {
    expect(chargeReason('2026-12-10')).toBe('Hub storage, Thu 10 Dec');
  });
});

describe('warnings', () => {
  it('none before day 14', () => {
    expect(warningDue(START, lagos('2026-12-15T23:00:00'))).toBeNull();
  });
  it('day 14, then day 25', () => {
    expect(warningDue(START, lagos('2026-12-16T09:00:00'))).toBe(14);
    expect(warningDue(START, lagos('2026-12-26T09:00:00'))).toBe(14);
    expect(warningDue(START, lagos('2026-12-27T09:00:00'))).toBe(25);
    expect(warningDue(START, lagos('2027-01-01T09:00:00'))).toBe(25);
  });
  it('after a gap, only the latest one is due', () => {
    expect(warningDue(START, lagos('2026-12-28T09:00:00'))).toBe(25);
  });
  it('none once it may be disposed of', () => {
    expect(warningDue(START, lagos('2027-01-02T09:00:00'))).toBeNull();
  });
});

describe('since when an item waits for its seller', () => {
  const base: StorageOrder = {
    paymentStatus: 'refunded',
    fulfillmentStatus: 'received_by_backoffice',
    failedChoice: null,
    failedChoiceAt: null,
    returnedToSellerAt: null,
    refundedAt: null,
    receivedAt: lagos('2026-11-30T10:00:00'),
    caseReturn: null,
  };

  it('a failed check the seller chose to collect: since they chose', () => {
    expect(storageStart({ ...base, failedChoice: 'collect', failedChoiceAt: START, refundedAt: START })).toEqual(START);
  });

  it('our rider is taking it back: not waiting for the seller', () => {
    expect(storageStart({ ...base, failedChoice: 'deliver', failedChoiceAt: START })).toBeNull();
  });

  it('a refunded order still at the hub: since the refund (or arrival, if later)', () => {
    const refunded = lagos('2026-12-01T12:00:00');
    expect(storageStart({ ...base, refundedAt: refunded })).toEqual(refunded);
    expect(storageStart({ ...base, refundedAt: lagos('2026-11-29T12:00:00') })).toEqual(base.receivedAt);
  });

  it('a paid order (on its way to the buyer, or the seller still choosing after a failed check): no storage', () => {
    expect(storageStart({ ...base, paymentStatus: 'paid' })).toBeNull();
  });

  it('already back with the seller, or not at the hub: none', () => {
    expect(storageStart({ ...base, failedChoice: 'collect', failedChoiceAt: START, returnedToSellerAt: START })).toBeNull();
    expect(storageStart({ ...base, fulfillmentStatus: 'cancelled', failedChoice: 'collect', failedChoiceAt: START })).toBeNull();
  });

  it("a buyer's return at the hub: since it arrived, unless our rider takes it or it's back", () => {
    const arrived = lagos('2026-12-03T11:00:00');
    const ret = { method: null, atHubSince: arrived, returnedAt: null };
    expect(storageStart({ ...base, paymentStatus: 'refunded', fulfillmentStatus: 'delivered', caseReturn: ret })).toEqual(arrived);
    expect(storageStart({ ...base, caseReturn: { ...ret, method: 'collect' } })).toEqual(arrived);
    expect(storageStart({ ...base, caseReturn: { ...ret, method: 'deliver' } })).toBeNull();
    expect(storageStart({ ...base, caseReturn: { ...ret, returnedAt: arrived } })).toBeNull();
  });
});
