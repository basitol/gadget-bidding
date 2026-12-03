/**
 * Pure rules for the hub desk (admin › Inspection hub): Lagos days, delivery windows, codes typed at
 * the counter, where an item at the hub stands, and what rider job an order needs. No database here,
 * so it's all unit-tested (hubDesk.logic.test.ts).
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Lagos is UTC+1 all year (no DST). */
const LAGOS = 1;

/* ---------------- Lagos time ---------------- */

const lagos = (d: Date) => {
  const l = new Date(d.getTime() + LAGOS * HOUR);
  return { y: l.getUTCFullYear(), m: l.getUTCMonth(), d: l.getUTCDate(), h: l.getUTCHours(), min: l.getUTCMinutes(), dow: l.getUTCDay() };
};
const lagosAt = (y: number, m: number, d: number, h: number) => new Date(Date.UTC(y, m, d, h) - LAGOS * HOUR);

/** "2026-12-03" for the Lagos day `d` falls on. */
export const lagosDayKey = (d: Date) => {
  const t = lagos(d);
  return `${t.y}-${String(t.m + 1).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
};

/** Midnight Lagos at the start of `d`'s day. */
export const startOfLagosDay = (d: Date) => {
  const t = lagos(d);
  return lagosAt(t.y, t.m, t.d, 0);
};

/** Midnight Lagos on the Monday of `d`'s week. */
export const startOfLagosWeek = (d: Date) => {
  const t = lagos(d);
  const back = (t.dow + 6) % 7;
  return lagosAt(t.y, t.m, t.d - back, 0);
};

/** Whole Lagos days between two times (0 = same day). */
export const lagosDaysBetween = (from: Date, to: Date) =>
  Math.round((startOfLagosDay(to).getTime() - startOfLagosDay(from).getTime()) / DAY);

/** A riders.off_on DATE (midnight UTC of that calendar date) is today in Lagos. */
export const isOffToday = (offOn: Date | null | undefined, now: Date) =>
  !!offOn && offOn.toISOString().slice(0, 10) === lagosDayKey(now);

/** "2026-12-03" → the DATE value to store for "off today". */
export const dateOnly = (key: string) => new Date(`${key}T00:00:00.000Z`);

/* ---------------- Delivery windows ---------------- */

/** The hub is closed on Sundays (same as drop-offs). */
const HUB_CLOSED_WEEKDAYS = [0];
/** Two-hour windows our riders work in: 10–12, 12–2, 2–4, 4–6. */
export const DELIVERY_WINDOW_STARTS = [10, 12, 14, 16];
const WINDOW_HOURS = 2;

export type DeliveryWindow = { start: string; end: string; label: string };

/** "12:00", "2:00 pm" */
const clock = (d: Date, withPeriod: boolean) => {
  const t = lagos(d);
  const h = t.h % 12 || 12;
  const mm = String(t.min).padStart(2, '0');
  return withPeriod ? `${h}:${mm} ${t.h < 12 ? 'am' : 'pm'}` : `${h}:${mm}`;
};
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayWord = (d: Date, now: Date) => {
  const days = lagosDaysBetween(now, d);
  return days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : DAYS[lagos(d).dow];
};

/** "2:00 – 4:00 pm", "10:00 am – 12:00 pm" (the start keeps am/pm only when it differs). */
export const windowTimes = (start: Date, end: Date) => {
  const samePeriod = lagos(start).h < 12 === lagos(end).h < 12;
  return `${clock(start, !samePeriod)} – ${clock(end, true)}`;
};

/** "Today, 2:00 – 4:00 pm" */
export const windowLabel = (start: Date, end: Date, now: Date) => `${dayWord(start, now)}, ${windowTimes(start, end)}`;

/**
 * Windows a delivery or return can be given: what's left of today (a window that hasn't ended),
 * then the next hub day's. Sundays are skipped.
 */
export const deliveryWindows = (now: Date): DeliveryWindow[] => {
  const out: DeliveryWindow[] = [];
  const t = lagos(now);
  let days = 0;
  for (let i = 0; i < 8 && days < 2; i++) {
    const dayStart = lagosAt(t.y, t.m, t.d + i, 0);
    if (HUB_CLOSED_WEEKDAYS.includes(lagos(dayStart).dow)) continue;
    let added = 0;
    for (const h of DELIVERY_WINDOW_STARTS) {
      const start = lagosAt(t.y, t.m, t.d + i, h);
      const end = new Date(start.getTime() + WINDOW_HOURS * HOUR);
      if (end.getTime() <= now.getTime()) continue;
      out.push({ start: start.toISOString(), end: end.toISOString(), label: windowLabel(start, end, now) });
      added++;
    }
    if (added) days++;
  }
  return out;
};

/** The window is one we offer (so a made-up range can't be saved). */
export const isOfferedWindow = (start: Date, end: Date) => {
  const t = lagos(start);
  return (
    !HUB_CLOSED_WEEKDAYS.includes(t.dow) &&
    t.min === 0 &&
    start.getUTCSeconds() === 0 &&
    start.getUTCMilliseconds() === 0 &&
    DELIVERY_WINDOW_STARTS.includes(t.h) &&
    end.getTime() - start.getTime() === WINDOW_HOURS * HOUR
  );
};

/* ---------------- Codes and shelves ---------------- */

export type CounterCode =
  | { kind: 'order'; value: string }
  | { kind: 'collect'; value: string }
  | { kind: 'return'; value: string };

/** How the counter's codes look, for placeholders and help text. */
export const COUNTER_CODE_EXAMPLES = {
  order: 'GB-MX60KXGQ-EBF7',
  collect: 'CL-MX60KXGQ-EBF7',
  return: 'RT-7K3QX',
} as const;

/**
 * What was typed or scanned at the counter: an order number ("GB-MX60KXGQ-EBF7", or just its
 * "MX60KXGQ-EBF7" part), a collection code for a failed item ("CL-MX60KXGQ-EBF7": the order number
 * with CL in place of GB) or a buyer's return code ("RT-7K3QX").
 */
export const parseCounterCode = (raw: unknown): CounterCode | null => {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (!v || v.length > 30) return null;
  if (/^RT-[A-Z0-9]{3,10}$/.test(v)) return { kind: 'return', value: v };
  const cl = v.match(/^CL-?([A-Z0-9]{3,}(?:-[A-Z0-9]{2,})*)$/);
  if (cl) return { kind: 'collect', value: cl[1] };
  // Order numbers are GB-<time>-<4 letters or digits>; the part after "GB-" alone is enough.
  if (/^[A-Z0-9]{5,12}-[A-Z0-9]{3,6}$/.test(v) && /[A-Z]/.test(v)) return { kind: 'order', value: `GB-${v}` };
  if (/^[A-Z]{2,4}-[A-Z0-9-]{3,20}$/.test(v)) return { kind: 'order', value: v };
  return null;
};

/** "a-3" → "A-3", "  b01 " → "B01"; null when it isn't a shelf code (letters, digits, one dash, ≤ 12). */
export const normalizeShelf = (raw: unknown): string | null | undefined => {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toUpperCase();
  if (!v) return null;
  return /^[A-Z0-9]{1,6}(-[A-Z0-9]{1,5})?$/.test(v) ? v : undefined;
};

/* ---------------- Rider jobs ---------------- */

export type JobKind = 'pickup' | 'delivery' | 'return';
export type JobStatus = 'needs_rider' | 'assigned' | 'out' | 'done';

const JOB_PREFIX: Record<JobKind, string> = { pickup: 'PU', delivery: 'DL', return: 'BK' };

/** GB-MX60KXGQ-EBF7 → DL-MX60KXGQ-EBF7 (delivery), PU-… (pickup), BK-… (back to the seller). */
export const jobNumber = (kind: JobKind, orderNumber: string) =>
  `${JOB_PREFIX[kind]}-${orderNumber.replace(/^[A-Za-z]+-/, '')}`;

/** What we need to know about an order to say which rider job it has. */
export type JobOrder = {
  paymentStatus: string | null;
  fulfillmentStatus: string | null;
  deliveryMethod: string;
  hubMethod: string | null;
  hasRiderBooking: boolean;
  inspectionPassed: boolean;
  inspectionFailed: boolean;
  failedChoice: string | null;
  returnedToSellerAt: Date | null;
  /** A buyer's return after a refund decision, once it's at the hub. */
  caseReturn: { atHub: boolean; method: string | null; returnedAt: Date | null } | null;
};

export type JobRow = { riderId: string | null; outAt: Date | null; doneAt: Date | null } | null;

/** Where a job of this kind stands for this order, or null if the order has no such job (now or before). */
export const jobStatus = (kind: JobKind, o: JobOrder, row: JobRow): JobStatus | null => {
  const fs = o.fulfillmentStatus ?? 'pending';
  const waiting = (): JobStatus => (row?.riderId ? 'assigned' : 'needs_rider');
  if (kind === 'pickup') {
    if (o.hubMethod !== 'rider' || !o.hasRiderBooking) return null;
    if (o.paymentStatus === 'paid' && fs === 'processing') return waiting();
    if (fs === 'sent_to_backoffice') return 'out';
    if (['received_by_backoffice', 'shipped', 'delivered'].includes(fs) || o.returnedToSellerAt) return 'done';
    return null;
  }
  if (kind === 'delivery') {
    if (o.deliveryMethod === 'pickup') return null;
    if (o.paymentStatus === 'paid' && fs === 'received_by_backoffice' && o.inspectionPassed) return waiting();
    if (fs === 'shipped') return 'out';
    if (fs === 'delivered') return 'done';
    return null;
  }
  // Back to the seller's shop: after a failed hub check, or a buyer's return they chose a rider for.
  if (o.caseReturn) {
    if (o.caseReturn.method !== 'deliver' || !o.caseReturn.atHub) return null;
    if (o.caseReturn.returnedAt) return 'done';
    return row?.outAt ? 'out' : waiting();
  }
  if (o.failedChoice !== 'deliver' || !o.inspectionFailed) return null;
  if (o.returnedToSellerAt) return 'done';
  if (o.paymentStatus !== 'refunded' || fs !== 'received_by_backoffice') return null;
  return row?.outAt ? 'out' : waiting();
};

/** Arrived within its window (a job with no window isn't counted). */
export const onTime = (doneAt: Date | null, windowEnd: Date | null) =>
  !doneAt || !windowEnd ? null : doneAt.getTime() <= windowEnd.getTime();

/* ---------------- Items at the hub ---------------- */

export type StockStage =
  | 'inspect'
  | 'failed'
  | 'ready_rider'
  | 'passed_pickup'
  | 'ready_pickup'
  | 'seller_collect'
  | 'seller_choosing';

export const STOCK_STAGE: Record<StockStage, { label: string; tone: 'info' | 'ok' | 'warn' | 'danger' | 'neutral'; filter: StockFilter | null }> = {
  inspect: { label: 'Waiting inspection', tone: 'info', filter: 'inspect' },
  failed: { label: 'Failed check', tone: 'danger', filter: null },
  ready_rider: { label: 'Ready for rider', tone: 'ok', filter: 'rider' },
  passed_pickup: { label: 'Passed', tone: 'ok', filter: 'pickup' },
  ready_pickup: { label: 'Ready for pickup', tone: 'ok', filter: 'pickup' },
  seller_collect: { label: 'Seller to collect', tone: 'warn', filter: 'collect' },
  seller_choosing: { label: 'Waiting for the seller', tone: 'warn', filter: null },
};

export type StockFilter = 'inspect' | 'rider' | 'pickup' | 'collect';

export type StockOrder = {
  paymentStatus: string | null;
  fulfillmentStatus: string | null;
  deliveryMethod: string;
  hasInspection: boolean;
  inspectionPassed: boolean;
  secondCheckPending: boolean;
  failedChoice: string | null;
  returnedToSellerAt: Date | null;
  /** A buyer's return at the hub after a refund decision. */
  caseReturn: { method: string | null; returnedAt: Date | null } | null;
};

/** Where an item at the hub stands, or null when it isn't on our shelves. */
export const stockStage = (o: StockOrder): StockStage | null => {
  const fs = o.fulfillmentStatus ?? 'pending';
  if (o.caseReturn) {
    if (o.caseReturn.returnedAt) return null;
    if (o.caseReturn.method === 'deliver') return 'ready_rider';
    if (o.caseReturn.method === 'collect') return 'seller_collect';
    return 'seller_choosing';
  }
  if (o.returnedToSellerAt) return null;
  if (fs === 'shipped') return o.deliveryMethod === 'pickup' && o.paymentStatus === 'paid' ? 'ready_pickup' : null;
  if (fs !== 'received_by_backoffice') return null;
  if (o.paymentStatus === 'refunded') {
    if (o.failedChoice === 'deliver') return 'ready_rider';
    if (o.failedChoice === 'collect') return 'seller_collect';
    return 'seller_choosing';
  }
  if (o.paymentStatus !== 'paid') return null;
  if (!o.hasInspection || o.secondCheckPending) return 'inspect';
  if (!o.inspectionPassed) return 'failed';
  return o.deliveryMethod === 'pickup' ? 'passed_pickup' : 'ready_rider';
};

/** "Today", "1 day", "9 days" */
export const atHubLabel = (days: number) => (days <= 0 ? 'Today' : days === 1 ? '1 day' : `${days} days`);

/* ---------------- Inspection queue tabs ---------------- */

/** The Inspection queue's tabs (admin › Inspection hub › Inspection queue). */
export const HUB_QUEUES = ['coming_in', 'at_hub', 'out', 'delivered'] as const;
export type HubQueue = (typeof HUB_QUEUES)[number];

export const isHubQueue = (v: unknown): v is HubQueue => typeof v === 'string' && (HUB_QUEUES as readonly string[]).includes(v);

/**
 * Which orders sit in a tab (a Prisma `where` for orders):
 * - coming in: paid, and sent to us or the seller chose drop-off / booked a rider;
 * - at the hub: checked in, paid or refunded (a failed check waits here to go back to the seller);
 * - out: paid and on its way to the buyer or ready to collect;
 * - delivered: paid and handed over.
 */
export const hubQueueWhere = (queue: HubQueue) => {
  switch (queue) {
    case 'coming_in':
      return {
        paymentStatus: 'paid',
        OR: [{ fulfillmentStatus: 'sent_to_backoffice' }, { fulfillmentStatus: 'processing', hubMethod: { not: null } }],
      };
    case 'at_hub':
      return { fulfillmentStatus: 'received_by_backoffice', paymentStatus: { in: ['paid', 'refunded'] } };
    case 'out':
      return { paymentStatus: 'paid', fulfillmentStatus: 'shipped' };
    case 'delivered':
      return { paymentStatus: 'paid', fulfillmentStatus: 'delivered' };
  }
};

/** Work tabs show the longest-waiting order first; Delivered is history, newest first. */
export const hubQueueOrder = (queue: HubQueue) => ({ createdAt: queue === 'delivered' ? ('desc' as const) : ('asc' as const) });
