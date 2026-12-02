/**
 * Hub desk rules (admin › Inspection hub): Lagos days, delivery windows, counter codes, shelves,
 * rider jobs and where an item at the hub stands.
 */
import {
  atHubLabel,
  dateOnly,
  deliveryWindows,
  isOfferedWindow,
  isOffToday,
  jobNumber,
  jobStatus,
  lagosDayKey,
  lagosDaysBetween,
  normalizeShelf,
  onTime,
  COUNTER_CODE_EXAMPLES,
  parseCounterCode,
  startOfLagosDay,
  startOfLagosWeek,
  stockStage,
  windowLabel,
  type JobOrder,
  type StockOrder,
} from './hubDesk.logic';

/** A UTC instant from a Lagos wall-clock time (UTC+1). */
const lagos = (iso: string) => new Date(new Date(`${iso}Z`).getTime() - 3_600_000);

describe('Lagos days', () => {
  it('keys the Lagos day, not the UTC one', () => {
    // 11:30 pm UTC on Dec 2 is 12:30 am Dec 3 in Lagos.
    expect(lagosDayKey(new Date('2026-12-02T23:30:00Z'))).toBe('2026-12-03');
    expect(lagosDayKey(new Date('2026-12-02T22:30:00Z'))).toBe('2026-12-02');
  });

  it('starts the day and the week (Monday) at midnight Lagos', () => {
    expect(startOfLagosDay(lagos('2026-12-03T15:00:00')).toISOString()).toBe('2026-12-02T23:00:00.000Z');
    // Thu Dec 3 2026 → Mon Nov 30.
    expect(startOfLagosWeek(lagos('2026-12-03T15:00:00')).toISOString()).toBe('2026-11-29T23:00:00.000Z');
    // A Sunday belongs to the week that started the Monday before.
    expect(startOfLagosWeek(lagos('2026-12-06T09:00:00')).toISOString()).toBe('2026-11-29T23:00:00.000Z');
    // Monday itself.
    expect(startOfLagosWeek(lagos('2026-11-30T00:10:00')).toISOString()).toBe('2026-11-29T23:00:00.000Z');
  });

  it('counts whole days between Lagos dates', () => {
    expect(lagosDaysBetween(lagos('2026-12-03T08:00:00'), lagos('2026-12-03T20:00:00'))).toBe(0);
    expect(lagosDaysBetween(lagos('2026-12-02T23:50:00'), lagos('2026-12-03T00:10:00'))).toBe(1);
    expect(lagosDaysBetween(lagos('2026-11-24T12:00:00'), lagos('2026-12-03T09:00:00'))).toBe(9);
  });

  it('reads "off today" from a DATE', () => {
    const now = lagos('2026-12-03T00:30:00');
    expect(isOffToday(dateOnly('2026-12-03'), now)).toBe(true);
    expect(isOffToday(dateOnly('2026-12-02'), now)).toBe(false);
    expect(isOffToday(null, now)).toBe(false);
  });

  it('says how long an item has been at the hub', () => {
    expect([0, 1, 2, 31].map(atHubLabel)).toEqual(['Today', '1 day', '2 days', '31 days']);
  });
});

describe('delivery windows', () => {
  it('offers what is left of today, then the next hub day', () => {
    // Thu 1:30 pm: 12–2 is still running; 2–4 and 4–6 are ahead; then Fri's four.
    const w = deliveryWindows(lagos('2026-12-03T13:30:00'));
    expect(w.map(x => x.label)).toEqual([
      'Today, 12:00 – 2:00 pm',
      'Today, 2:00 – 4:00 pm',
      'Today, 4:00 – 6:00 pm',
      'Tomorrow, 10:00 am – 12:00 pm',
      'Tomorrow, 12:00 – 2:00 pm',
      'Tomorrow, 2:00 – 4:00 pm',
      'Tomorrow, 4:00 – 6:00 pm',
    ]);
    expect(w[1].start).toBe(lagos('2026-12-03T14:00:00').toISOString());
    expect(w[1].end).toBe(lagos('2026-12-03T16:00:00').toISOString());
  });

  it('skips Sunday', () => {
    // Sat 7 pm: nothing left today, Sunday closed, Monday's windows next (and Tuesday's).
    const w = deliveryWindows(lagos('2026-12-05T19:00:00'));
    expect(w[0].label).toBe('Mon, 10:00 am – 12:00 pm');
    expect(w).toHaveLength(8);
    expect(w.every(x => new Date(x.start).getUTCDay() !== 0)).toBe(true);
  });

  it('only accepts windows we offer', () => {
    expect(isOfferedWindow(lagos('2026-12-03T14:00:00'), lagos('2026-12-03T16:00:00'))).toBe(true);
    expect(isOfferedWindow(lagos('2026-12-03T15:00:00'), lagos('2026-12-03T17:00:00'))).toBe(false);
    expect(isOfferedWindow(lagos('2026-12-03T14:00:00'), lagos('2026-12-03T18:00:00'))).toBe(false);
    // Sunday
    expect(isOfferedWindow(lagos('2026-12-06T14:00:00'), lagos('2026-12-06T16:00:00'))).toBe(false);
  });

  it('labels a window relative to now', () => {
    const now = lagos('2026-12-03T09:00:00');
    expect(windowLabel(lagos('2026-12-03T10:00:00'), lagos('2026-12-03T12:00:00'), now)).toBe('Today, 10:00 am – 12:00 pm');
    expect(windowLabel(lagos('2026-12-05T16:00:00'), lagos('2026-12-05T18:00:00'), now)).toBe('Sat, 4:00 – 6:00 pm');
  });
});

describe('counter codes and shelves', () => {
  it('reads order numbers, collection codes and return codes', () => {
    // Real order numbers: GB-<time>-<4 chars>; the collection code swaps GB for CL.
    expect(parseCounterCode('GB-MX60KXGQ-EBF7')).toEqual({ kind: 'order', value: 'GB-MX60KXGQ-EBF7' });
    expect(parseCounterCode(' gb-mx60kxgq-ebf7 ')).toEqual({ kind: 'order', value: 'GB-MX60KXGQ-EBF7' });
    // The part after "GB-" is enough.
    expect(parseCounterCode('mx60kxgq-ebf7')).toEqual({ kind: 'order', value: 'GB-MX60KXGQ-EBF7' });
    expect(parseCounterCode(' cl-mx60kxgq-ebf7 ')).toEqual({ kind: 'collect', value: 'MX60KXGQ-EBF7' });
    expect(parseCounterCode('CLMX60KXGQ-EBF7')).toEqual({ kind: 'collect', value: 'MX60KXGQ-EBF7' });
    expect(COUNTER_CODE_EXAMPLES).toEqual({ order: 'GB-MX60KXGQ-EBF7', collect: 'CL-MX60KXGQ-EBF7', return: 'RT-7K3QX' });
    // Any other prefixed number still reads as typed (older test data).
    expect(parseCounterCode(' gv-21015 ')).toEqual({ kind: 'order', value: 'GV-21015' });
    expect(parseCounterCode('CL-20910')).toEqual({ kind: 'collect', value: '20910' });
    // Digits alone are never one of our order numbers.
    expect(parseCounterCode('21015')).toBeNull();
    expect(parseCounterCode('CL-')).toBeNull();
    expect(parseCounterCode('rt-7k3qx')).toEqual({ kind: 'return', value: 'RT-7K3QX' });
    expect(parseCounterCode('')).toBeNull();
    expect(parseCounterCode('hello there')).toBeNull();
    expect(parseCounterCode(42)).toBeNull();
  });

  it('cleans shelf codes and refuses anything else', () => {
    expect(normalizeShelf(' a-03 ')).toBe('A-03');
    expect(normalizeShelf('B01')).toBe('B01');
    expect(normalizeShelf('')).toBeNull();
    expect(normalizeShelf(null)).toBeNull();
    expect(normalizeShelf('A--3')).toBeUndefined();
    expect(normalizeShelf('shelf near the door')).toBeUndefined();
    expect(normalizeShelf(12)).toBeUndefined();
  });

  it('numbers jobs after the order', () => {
    expect(jobNumber('delivery', 'GB-MX60KXGQ-EBF7')).toBe('DL-MX60KXGQ-EBF7');
    expect(jobNumber('delivery', 'GV-21012')).toBe('DL-21012');
    expect(jobNumber('pickup', 'GV-21031')).toBe('PU-21031');
    expect(jobNumber('return', 'GV-20910')).toBe('BK-20910');
  });
});

const order = (o: Partial<JobOrder> = {}): JobOrder => ({
  paymentStatus: 'paid',
  fulfillmentStatus: 'processing',
  deliveryMethod: 'delivery',
  hubMethod: null,
  hasRiderBooking: false,
  inspectionPassed: false,
  inspectionFailed: false,
  failedChoice: null,
  returnedToSellerAt: null,
  caseReturn: null,
  ...o,
});
const rider = { riderId: 'r1', outAt: null, doneAt: null };

describe('rider jobs', () => {
  it('pickup: booked by the seller, then out, then at the hub', () => {
    const booked = order({ hubMethod: 'rider', hasRiderBooking: true });
    expect(jobStatus('pickup', booked, null)).toBe('needs_rider');
    expect(jobStatus('pickup', booked, rider)).toBe('assigned');
    expect(jobStatus('pickup', { ...booked, fulfillmentStatus: 'sent_to_backoffice' }, rider)).toBe('out');
    expect(jobStatus('pickup', { ...booked, fulfillmentStatus: 'received_by_backoffice' }, rider)).toBe('done');
    // Drop-off: no pickup job.
    expect(jobStatus('pickup', order({ hubMethod: 'dropoff' }), null)).toBeNull();
  });

  it('delivery: only once every check passed, and never for hub pickup', () => {
    const atHub = order({ fulfillmentStatus: 'received_by_backoffice' });
    expect(jobStatus('delivery', atHub, null)).toBeNull();
    expect(jobStatus('delivery', { ...atHub, inspectionPassed: true }, null)).toBe('needs_rider');
    expect(jobStatus('delivery', { ...atHub, inspectionPassed: true }, rider)).toBe('assigned');
    expect(jobStatus('delivery', { ...atHub, inspectionPassed: true, fulfillmentStatus: 'shipped' }, rider)).toBe('out');
    expect(jobStatus('delivery', { ...atHub, inspectionPassed: true, fulfillmentStatus: 'delivered' }, rider)).toBe('done');
    expect(jobStatus('delivery', { ...atHub, inspectionPassed: true, deliveryMethod: 'pickup' }, null)).toBeNull();
    // Failed and refunded: it goes back to the seller, not to the buyer.
    expect(
      jobStatus('delivery', { ...atHub, paymentStatus: 'refunded', inspectionFailed: true, failedChoice: 'deliver' }, null)
    ).toBeNull();
  });

  it('return after a failed check: only when the seller chose a rider, until it is handed back', () => {
    const failed = order({
      fulfillmentStatus: 'received_by_backoffice',
      paymentStatus: 'refunded',
      inspectionFailed: true,
      failedChoice: 'deliver',
    });
    expect(jobStatus('return', failed, null)).toBe('needs_rider');
    expect(jobStatus('return', failed, rider)).toBe('assigned');
    expect(jobStatus('return', failed, { ...rider, outAt: new Date() })).toBe('out');
    expect(jobStatus('return', { ...failed, returnedToSellerAt: new Date(), fulfillmentStatus: 'cancelled' }, rider)).toBe('done');
    expect(jobStatus('return', { ...failed, failedChoice: 'collect' }, null)).toBeNull();
    // Still waiting for the seller's choice (not refunded yet).
    expect(jobStatus('return', { ...failed, paymentStatus: 'paid', failedChoice: null }, null)).toBeNull();
  });

  it("return of a buyer's item after a case: once it's at the hub and the seller chose a rider", () => {
    const delivered = order({ fulfillmentStatus: 'delivered', paymentStatus: 'refunded', inspectionPassed: true });
    expect(jobStatus('return', { ...delivered, caseReturn: { atHub: false, method: 'deliver', returnedAt: null } }, null)).toBeNull();
    expect(jobStatus('return', { ...delivered, caseReturn: { atHub: true, method: 'collect', returnedAt: null } }, null)).toBeNull();
    expect(jobStatus('return', { ...delivered, caseReturn: { atHub: true, method: 'deliver', returnedAt: null } }, null)).toBe(
      'needs_rider'
    );
    expect(
      jobStatus('return', { ...delivered, caseReturn: { atHub: true, method: 'deliver', returnedAt: new Date() } }, rider)
    ).toBe('done');
    // The delivery to the buyer is still a finished job.
    expect(jobStatus('delivery', { ...delivered, caseReturn: { atHub: true, method: 'deliver', returnedAt: null } }, null)).toBe(
      'done'
    );
  });

  it('on time means arrived by the end of the window', () => {
    const end = lagos('2026-12-03T16:00:00');
    expect(onTime(lagos('2026-12-03T15:59:00'), end)).toBe(true);
    expect(onTime(lagos('2026-12-03T16:00:00'), end)).toBe(true);
    expect(onTime(lagos('2026-12-03T16:01:00'), end)).toBe(false);
    expect(onTime(null, end)).toBeNull();
    expect(onTime(lagos('2026-12-03T15:00:00'), null)).toBeNull();
  });
});

const stock = (o: Partial<StockOrder> = {}): StockOrder => ({
  paymentStatus: 'paid',
  fulfillmentStatus: 'received_by_backoffice',
  deliveryMethod: 'delivery',
  hasInspection: false,
  inspectionPassed: false,
  secondCheckPending: false,
  failedChoice: null,
  returnedToSellerAt: null,
  caseReturn: null,
  ...o,
});

describe('items at the hub', () => {
  it('waits for the check, then goes to a rider or the pickup shelf', () => {
    expect(stockStage(stock())).toBe('inspect');
    expect(stockStage(stock({ hasInspection: true, inspectionPassed: true }))).toBe('ready_rider');
    expect(stockStage(stock({ hasInspection: true, inspectionPassed: true, deliveryMethod: 'pickup' }))).toBe('passed_pickup');
    expect(stockStage(stock({ fulfillmentStatus: 'shipped', deliveryMethod: 'pickup' }))).toBe('ready_pickup');
    // Shipped to a buyer's address: it left the hub.
    expect(stockStage(stock({ fulfillmentStatus: 'shipped' }))).toBeNull();
  });

  it('a failed check waits for the seller, then goes back to them', () => {
    expect(stockStage(stock({ hasInspection: true }))).toBe('failed');
    expect(stockStage(stock({ hasInspection: true, secondCheckPending: true }))).toBe('inspect');
    expect(stockStage(stock({ hasInspection: true, paymentStatus: 'refunded', failedChoice: 'collect' }))).toBe('seller_collect');
    expect(stockStage(stock({ hasInspection: true, paymentStatus: 'refunded', failedChoice: 'deliver' }))).toBe('ready_rider');
    expect(
      stockStage(stock({ hasInspection: true, paymentStatus: 'refunded', failedChoice: 'collect', returnedToSellerAt: new Date() }))
    ).toBeNull();
  });

  it("a buyer's returned item waits for the seller's choice", () => {
    const back = stock({ fulfillmentStatus: 'delivered', paymentStatus: 'refunded' });
    expect(stockStage({ ...back, caseReturn: { method: null, returnedAt: null } })).toBe('seller_choosing');
    expect(stockStage({ ...back, caseReturn: { method: 'collect', returnedAt: null } })).toBe('seller_collect');
    expect(stockStage({ ...back, caseReturn: { method: 'deliver', returnedAt: null } })).toBe('ready_rider');
    expect(stockStage({ ...back, caseReturn: { method: 'deliver', returnedAt: new Date() } })).toBeNull();
  });

  it('nothing on the shelves before check-in or after it left', () => {
    expect(stockStage(stock({ fulfillmentStatus: 'processing' }))).toBeNull();
    expect(stockStage(stock({ fulfillmentStatus: 'sent_to_backoffice' }))).toBeNull();
    expect(stockStage(stock({ fulfillmentStatus: 'delivered' }))).toBeNull();
    expect(stockStage(stock({ paymentStatus: 'pending' }))).toBeNull();
  });
});
