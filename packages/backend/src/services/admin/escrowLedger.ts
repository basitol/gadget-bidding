/**
 * The pure parts of the admin money pages (Payouts & escrow): the escrow ledger composed from rows
 * we already keep (orders, payouts, refunds), its CSV, per-day totals for reconciliation, the
 * 6 pm run preview's charges, and how Paystack keys are shown. No database, no network.
 *
 * Nothing here moves money or is used to move money: it only reads and describes. The 6 pm run
 * itself lives in services/seller/payouts.service.ts.
 */

const HOUR = 3_600_000;
/** Lagos is UTC+1 all year. */
const LAGOS_OFFSET_MS = HOUR;

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** "2026-11-24": the Lagos calendar day of `d`. */
export const lagosDay = (d: Date) => new Date(d.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);

/** Midnight Lagos (as a UTC instant) at the start of the Lagos day "YYYY-MM-DD". */
export const lagosMidnight = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS);

/** Monday 00:00 Lagos of the week that holds `now`. */
export const lagosWeekStart = (now: Date) => {
  const lagos = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const daysSinceMonday = (lagos.getUTCDay() + 6) % 7;
  return lagosMidnight(new Date(lagos.getTime() - daysSinceMonday * 24 * HOUR).toISOString().slice(0, 10));
};

/** The 1st of the Lagos month that holds `now`, 00:00 Lagos. */
export const lagosMonthStart = (now: Date) => lagosMidnight(`${lagosDay(now).slice(0, 8)}01`);

/* ---------------- How a buyer paid ---------------- */

export type PayMethod = 'card' | 'bank_transfer' | 'ussd' | 'wallet' | 'other';

/** Paystack's channel or our payment_method ("card", "bank_transfer", "ussd", …) → one of ours. */
export const payMethodOf = (raw: string | null | undefined): PayMethod => {
  const s = String(raw ?? '').toLowerCase();
  if (!s) return 'other';
  if (s === 'wallet') return 'wallet';
  if (s.includes('transfer') || s === 'bank') return 'bank_transfer';
  if (s.includes('ussd')) return 'ussd';
  if (s.includes('card')) return 'card';
  return 'other';
};

export const PAY_METHOD_WORD: Record<PayMethod, string> = {
  card: 'card',
  bank_transfer: 'transfer',
  ussd: 'USSD',
  wallet: 'wallet',
  other: 'Paystack',
};

/** "RF-20840" for order GV-20840 (one full refund per order, so the order names it). */
export const refundCode = (orderNumber: string) => `RF-${orderNumber.replace(/^[A-Z]+-/i, '')}`;

/* ---------------- The escrow ledger ---------------- */

/** One paid order, as the ledger needs it. Times are when each thing happened (null: not yet). */
export type OrderFact = {
  id: string;
  number: string;
  /** What the buyer paid (price + delivery). */
  total: number;
  fee: number;
  delivery: number;
  sellerPayout: number;
  paidAt: Date | null;
  method: PayMethod;
  payReference: string | null;
  refundedAt: Date | null;
  refundReference: string | null;
  refundTo: 'card' | 'wallet' | null;
  payoutStatus: string | null;
  payoutBatchId: string | null;
  payoutPaidAt: Date | null;
  payoutReference: string | null;
  sellerName: string | null;
};

/** One 6 pm payout that was paid (sent to the seller). */
export type BatchFact = {
  id: string;
  reference: string;
  /** What the seller got (after charges). */
  amount: number;
  /** Charges taken off it (they stay with us). */
  charges: number;
  paidAt: Date;
  sellerName: string | null;
  /** Its orders, oldest first. */
  orders: { id: string; number: string }[];
};

export type LedgerKind = 'payment_in' | 'refund' | 'payout' | 'seller_charges' | 'platform_fee' | 'delivery_fee';
export type LedgerGroup = 'in' | 'out' | 'fees';

export type LedgerEntry = {
  id: string;
  at: string;
  kind: LedgerKind;
  group: LedgerGroup;
  /** + money into escrow, − money out of it. */
  amount: number;
  order_id: string | null;
  order_number: string | null;
  /** A payout that covers several orders: how many besides `order_number`. */
  more_orders: number;
  reference: string | null;
  /** The grey line under the entry: "card", "Fee earned · 5%", "TechSwap Lagos". */
  detail: string;
  /** Payouts link to their page. */
  payout_id: string | null;
  /** Escrow after this entry. */
  balance: number;
};

/** Same moment: money in first, then refunds, then what a payout releases. */
const KIND_ORDER: Record<LedgerKind, number> = {
  payment_in: 0,
  refund: 1,
  payout: 2,
  seller_charges: 3,
  platform_fee: 4,
  delivery_fee: 5,
};

const GROUP: Record<LedgerKind, LedgerGroup> = {
  payment_in: 'in',
  refund: 'out',
  payout: 'out',
  seller_charges: 'fees',
  platform_fee: 'fees',
  delivery_fee: 'fees',
};

/** "5%" (one decimal when it isn't whole). */
const percent = (fee: number, price: number) => {
  if (!(price > 0)) return null;
  const p = Math.round((fee / price) * 1000) / 10;
  return `${p}%`;
};

/**
 * Every naira into and out of escrow, oldest first, with the balance after each entry.
 *
 *   in:   the buyer's payment (card, transfer, USSD or wallet) for each paid order
 *   out:  refunds (the whole payment); each paid 6 pm payout (what the seller got);
 *         and, when an order is paid out, the parts that stay with us: platform fee,
 *         delivery fee, and charges taken off the payout.
 *
 * So a paid-out order adds up to zero: total = seller payout + platform fee + delivery fee, and a
 * payout's amount + its charges = the seller payouts of its orders. Orders paid out before the
 * 6 pm payouts existed (no batch) release their seller payout one order at a time.
 */
export const composeLedger = (orders: OrderFact[], batches: BatchFact[]): LedgerEntry[] => {
  type Draft = Omit<LedgerEntry, 'balance' | 'group' | 'at'> & { at: Date };
  const drafts: Draft[] = [];
  const paidBatches = new Map(batches.map(b => [b.id, b]));
  const entry = (d: Omit<Draft, 'more_orders' | 'payout_id'> & Partial<Pick<Draft, 'more_orders' | 'payout_id'>>) =>
    drafts.push({ more_orders: 0, payout_id: null, ...d });

  for (const o of orders) {
    if (o.paidAt) {
      entry({
        id: `in:${o.id}`,
        at: o.paidAt,
        kind: 'payment_in',
        amount: round2(o.total),
        order_id: o.id,
        order_number: o.number,
        reference: o.payReference,
        detail: PAY_METHOD_WORD[o.method],
      });
    }
    if (o.refundedAt) {
      entry({
        id: `refund:${o.id}`,
        at: o.refundedAt,
        kind: 'refund',
        amount: -round2(o.total),
        order_id: o.id,
        order_number: o.number,
        reference: o.refundReference ?? refundCode(o.number),
        detail: o.refundTo === 'wallet' ? 'To their wallet' : o.refundTo === 'card' ? 'Back through Paystack' : 'Refund',
      });
    }
    if (o.payoutStatus !== 'paid') continue;
    const batch = o.payoutBatchId ? paidBatches.get(o.payoutBatchId) : undefined;
    const at = batch?.paidAt ?? o.payoutPaidAt;
    if (!at) continue;
    if (!batch) {
      entry({
        id: `payout:${o.id}`,
        at,
        kind: 'payout',
        amount: -round2(o.sellerPayout),
        order_id: o.id,
        order_number: o.number,
        reference: o.payoutReference,
        detail: o.sellerName ?? 'Seller',
      });
    }
    if (o.fee > 0) {
      const rate = percent(o.fee, o.total - o.delivery);
      entry({
        id: `fee:${o.id}`,
        at,
        kind: 'platform_fee',
        amount: -round2(o.fee),
        order_id: o.id,
        order_number: o.number,
        reference: batch?.reference ?? o.payoutReference,
        detail: rate ? `Fee earned · ${rate}` : 'Fee earned',
        payout_id: batch?.id ?? null,
      });
    }
    if (o.delivery > 0) {
      entry({
        id: `delivery:${o.id}`,
        at,
        kind: 'delivery_fee',
        amount: -round2(o.delivery),
        order_id: o.id,
        order_number: o.number,
        reference: batch?.reference ?? o.payoutReference,
        detail: 'Delivery fee',
        payout_id: batch?.id ?? null,
      });
    }
  }

  for (const b of batches) {
    const first = b.orders[0];
    entry({
      id: `payout:${b.id}`,
      at: b.paidAt,
      kind: 'payout',
      amount: -round2(b.amount),
      order_id: first?.id ?? null,
      order_number: first?.number ?? null,
      more_orders: Math.max(0, b.orders.length - 1),
      reference: b.reference,
      detail: b.sellerName ?? 'Seller',
      payout_id: b.id,
    });
    if (b.charges > 0) {
      entry({
        id: `charges:${b.id}`,
        at: b.paidAt,
        kind: 'seller_charges',
        amount: -round2(b.charges),
        order_id: first?.id ?? null,
        order_number: first?.number ?? null,
        more_orders: Math.max(0, b.orders.length - 1),
        reference: b.reference,
        detail: 'Charges taken off the payout',
        payout_id: b.id,
      });
    }
  }

  drafts.sort(
    (a, b) => a.at.getTime() - b.at.getTime() || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  let balance = 0;
  return drafts.map(d => {
    balance = round2(balance + d.amount);
    return { ...d, at: d.at.toISOString(), group: GROUP[d.kind], balance };
  });
};

/** Orders whose money is still in escrow: paid, not refunded, not paid out. */
export const ordersInEscrow = (orders: OrderFact[]) => orders.filter(o => o.paidAt && !o.refundedAt && o.payoutStatus !== 'paid');

export type LedgerFilter = 'all' | LedgerGroup;

/** The tab (all / in / out / fees) and a search on order number or reference. */
export const filterLedger = (entries: LedgerEntry[], filter: LedgerFilter, search?: string) => {
  const q = search?.trim().toLowerCase();
  return entries.filter(
    e =>
      (filter === 'all' || e.group === filter) &&
      (!q || e.order_number?.toLowerCase().includes(q) || e.reference?.toLowerCase().includes(q))
  );
};

export const ledgerCounts = (entries: LedgerEntry[], search?: string): Record<LedgerFilter, number> => {
  const shown = filterLedger(entries, 'all', search);
  return {
    all: shown.length,
    in: shown.filter(e => e.group === 'in').length,
    out: shown.filter(e => e.group === 'out').length,
    fees: shown.filter(e => e.group === 'fees').length,
  };
};

export type LedgerStats = {
  in_escrow: number;
  orders_waiting: number;
  money_in_today: number;
  payments_today: number;
  fees_this_month: number;
};

export const ledgerStats = (entries: LedgerEntry[], orders: OrderFact[], now = new Date()): LedgerStats => {
  const today = lagosDay(now);
  const month = lagosMonthStart(now).getTime();
  const inToday = entries.filter(e => e.kind === 'payment_in' && lagosDay(new Date(e.at)) === today);
  return {
    in_escrow: entries.length ? entries[entries.length - 1].balance : 0,
    orders_waiting: ordersInEscrow(orders).length,
    money_in_today: round2(inToday.reduce((s, e) => s + e.amount, 0)),
    payments_today: inToday.length,
    fees_this_month: round2(
      -entries.filter(e => e.group === 'fees' && new Date(e.at).getTime() >= month).reduce((s, e) => s + e.amount, 0)
    ),
  };
};

/* ---------------- CSV ---------------- */

const ENTRY_WORD: Record<LedgerKind, string> = {
  payment_in: 'Payment in',
  refund: 'Refund',
  payout: 'Payout',
  seller_charges: 'Seller charges',
  platform_fee: 'Platform fee',
  delivery_fee: 'Delivery fee',
};
export const entryWord = (k: LedgerKind) => ENTRY_WORD[k];

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (=, +, -, @, tab, return at the
 * start) gets a leading apostrophe; anything with a comma, quote or line break is quoted.
 */
export const csvCell = (value: string | number | null | undefined) => {
  if (value == null) return '';
  if (typeof value === 'number') return value.toFixed(2);
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** "2026-11-24 18:00" in Lagos time. */
export const lagosStamp = (iso: string) => {
  const d = new Date(Date.parse(iso) + LAGOS_OFFSET_MS);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
};

/** The ledger as CSV, in the order given (newest first on the page). Amounts in naira, 2 places. */
export const ledgerCsv = (entries: LedgerEntry[]) => {
  const head = ['Time (Lagos)', 'Entry', 'Detail', 'Order', 'More orders', 'Reference', 'In', 'Out', 'Balance'];
  const rows = entries.map(e =>
    [
      csvCell(lagosStamp(e.at)),
      csvCell(ENTRY_WORD[e.kind]),
      csvCell(e.detail),
      csvCell(e.order_number),
      e.more_orders ? String(e.more_orders) : '',
      csvCell(e.reference),
      e.amount > 0 ? csvCell(e.amount) : '',
      e.amount < 0 ? csvCell(-e.amount) : '',
      csvCell(e.balance),
    ].join(',')
  );
  return [head.join(','), ...rows].join('\r\n') + '\r\n';
};

/* ---------------- Reconciliation: our side of one day ---------------- */

export type Tally = { count: number; amount: number };
export type DaySide = {
  day: string;
  payments: Record<PayMethod, Tally>;
  /** Card, transfer and USSD: the money Paystack should settle to us for this day. */
  through_paystack: Tally;
  payouts: Tally;
  refunds: Tally;
  fees: Tally;
};

const tally = (rows: { amount: number }[]): Tally => ({
  count: rows.length,
  amount: round2(Math.abs(rows.reduce((s, r) => s + r.amount, 0))),
});

/**
 * Our ledger's totals for one Lagos day. `methods` tells payment entries apart (the ledger line
 * only carries the method's word), keyed by order id.
 */
export const daySide = (entries: LedgerEntry[], day: string, methods: Map<string, PayMethod>): DaySide => {
  const on = entries.filter(e => lagosDay(new Date(e.at)) === day);
  const ins = on.filter(e => e.kind === 'payment_in');
  const by = (m: PayMethod) => tally(ins.filter(e => (e.order_id ? methods.get(e.order_id) : undefined) === m));
  const payments = { card: by('card'), bank_transfer: by('bank_transfer'), ussd: by('ussd'), wallet: by('wallet'), other: by('other') };
  return {
    day,
    payments,
    through_paystack: {
      count: payments.card.count + payments.bank_transfer.count + payments.ussd.count + payments.other.count,
      amount: round2(payments.card.amount + payments.bank_transfer.amount + payments.ussd.amount + payments.other.amount),
    },
    payouts: tally(on.filter(e => e.kind === 'payout')),
    refunds: tally(on.filter(e => e.kind === 'refund')),
    fees: tally(on.filter(e => e.group === 'fees')),
  };
};

/** The last `n` Lagos days, oldest first, ending today. */
export const lastDays = (now: Date, n: number) =>
  Array.from({ length: n }, (_, i) => lagosDay(new Date(now.getTime() - (n - 1 - i) * 24 * HOUR)));

/* ---------------- The next 6 pm run (preview only) ---------------- */

/**
 * What a seller would get at the next run: the run takes pending charges off, oldest first, each
 * only while something is left to send (charges are never split). Same rule as batchSeller in
 * payouts.service.ts; this copy only previews it on the Payout runs page and never moves money.
 */
export const previewAfterCharges = (gross: number, charges: number[]) => {
  let amount = round2(gross);
  let taken = 0;
  for (const raw of charges) {
    const c = round2(raw);
    if (c > 0 && c < amount) {
      amount = round2(amount - c);
      taken = round2(taken + c);
    }
  }
  return { amount, charges: taken };
};

/* ---------------- Paystack keys ---------------- */

export type PaystackMode = 'live' | 'test' | 'not_set';

export const paystackModeOf = (secretKey: string): PaystackMode =>
  secretKey.startsWith('sk_live_') ? 'live' : secretKey.startsWith('sk_test_') ? 'test' : 'not_set';

/** "sk_test_••••3f0b": the kind of key and its last 4 characters, never more. */
export const maskKey = (key: string) => {
  const k = key.trim();
  if (!k) return null;
  const prefix = /^(sk|pk)_(live|test)_/.exec(k)?.[0] ?? '';
  if (k.length - prefix.length < 8) return `${prefix}••••`;
  return `${prefix}••••${k.slice(-4)}`;
};
