/**
 * The escrow ledger and the other pure parts of Admin › Payouts & escrow (money.service reads the
 * rows; this composes them). Nothing here moves money.
 */
import {
  BatchFact,
  OrderFact,
  composeLedger,
  csvCell,
  daySide,
  filterLedger,
  lagosDay,
  lagosMonthStart,
  lagosStamp,
  lagosWeekStart,
  lastDays,
  ledgerCounts,
  ledgerCsv,
  ledgerStats,
  maskKey,
  ordersInEscrow,
  payMethodOf,
  paystackModeOf,
  previewAfterCharges,
  refundCode,
} from './escrowLedger';

const at = (s: string) => new Date(s);

const order = (over: Partial<OrderFact> & Pick<OrderFact, 'id' | 'number'>): OrderFact => ({
  total: 527_000,
  fee: 26_000,
  delivery: 7_000,
  sellerPayout: 494_000,
  paidAt: at('2026-11-24T09:00:00Z'),
  method: 'card',
  payReference: 'GB-T-AAA',
  refundedAt: null,
  refundReference: null,
  refundTo: null,
  payoutStatus: 'pending',
  payoutBatchId: null,
  payoutPaidAt: null,
  payoutReference: null,
  sellerName: 'GameHub NG',
  ...over,
});

describe('composeLedger: every naira in and out of escrow', () => {
  it('records a payment in and keeps it in escrow until the order is paid out', () => {
    const entries = composeLedger([order({ id: 'o1', number: 'GV-1' })], []);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'payment_in', group: 'in', amount: 527_000, balance: 527_000, reference: 'GB-T-AAA', detail: 'card' });
  });

  it('a paid 6 pm payout releases the seller payout, the platform fee and the delivery fee: the order nets to zero', () => {
    const o1 = order({ id: 'o1', number: 'GV-1', payoutStatus: 'paid', payoutBatchId: 'b1' });
    const o2 = order({
      id: 'o2',
      number: 'GV-2',
      total: 200_000,
      fee: 12_000,
      delivery: 0,
      sellerPayout: 188_000,
      method: 'wallet',
      payReference: 'Wallet',
      payoutStatus: 'paid',
      payoutBatchId: 'b1',
    });
    // ₦2,000 return charge taken off the payout: the seller gets 494,000 + 188,000 − 2,000.
    const batch: BatchFact = {
      id: 'b1',
      reference: 'PO-20261124-ABC123',
      amount: 680_000,
      charges: 2_000,
      paidAt: at('2026-11-24T17:00:00Z'),
      sellerName: 'GameHub NG',
      orders: [
        { id: 'o1', number: 'GV-1' },
        { id: 'o2', number: 'GV-2' },
      ],
    };
    const entries = composeLedger([o1, o2], [batch]);
    const kinds = entries.map(e => e.kind);
    expect(kinds).toEqual(['payment_in', 'payment_in', 'payout', 'seller_charges', 'platform_fee', 'platform_fee', 'delivery_fee']);
    expect(entries[entries.length - 1].balance).toBe(0);
    const payout = entries.find(e => e.kind === 'payout')!;
    expect(payout).toMatchObject({ amount: -680_000, reference: 'PO-20261124-ABC123', order_number: 'GV-1', more_orders: 1, payout_id: 'b1' });
    expect(entries.find(e => e.id === 'fee:o1')!.detail).toBe('Fee earned · 5%');
    expect(entries.find(e => e.id === 'fee:o2')!.detail).toBe('Fee earned · 6%');
  });

  it('a refund sends the whole payment back', () => {
    const o = order({
      id: 'o1',
      number: 'GV-20840',
      refundedAt: at('2026-11-25T10:00:00Z'),
      refundTo: 'card',
      refundReference: 'PSR-991',
      payoutStatus: 'held',
    });
    const entries = composeLedger([o], []);
    expect(entries.map(e => [e.kind, e.amount, e.balance])).toEqual([
      ['payment_in', 527_000, 527_000],
      ['refund', -527_000, 0],
    ]);
    expect(entries[1]).toMatchObject({ reference: 'PSR-991', detail: 'Back through Paystack', group: 'out' });
  });

  it('a wallet refund without a stored reference is named after the order', () => {
    const o = order({ id: 'o1', number: 'GV-20981', refundedAt: at('2026-11-25T10:00:00Z'), refundTo: 'wallet' });
    expect(composeLedger([o], [])[1]).toMatchObject({ reference: 'RF-20981', detail: 'To their wallet' });
  });

  it('orders paid out before the 6 pm payouts (no batch) release their seller payout one by one', () => {
    const o = order({
      id: 'o1',
      number: 'GV-9',
      payoutStatus: 'paid',
      payoutPaidAt: at('2026-11-26T12:00:00Z'),
      payoutReference: 'MANUAL-GV-9',
    });
    const entries = composeLedger([o], []);
    expect(entries.map(e => e.kind)).toEqual(['payment_in', 'payout', 'platform_fee', 'delivery_fee']);
    expect(entries.find(e => e.kind === 'payout')).toMatchObject({ amount: -494_000, reference: 'MANUAL-GV-9' });
    expect(entries[entries.length - 1].balance).toBe(0);
  });

  it('an order in a payout that was not paid (failed, or still sending) stays in escrow', () => {
    const o = order({ id: 'o1', number: 'GV-1', payoutStatus: 'paid', payoutBatchId: 'missing' });
    // payoutStatus paid but neither a paid batch nor a payout time: nothing can be placed.
    expect(composeLedger([o], []).map(e => e.kind)).toEqual(['payment_in']);
  });

  it('sorts by time (in before out at the same moment) and keeps a running balance', () => {
    const a = order({ id: 'a', number: 'GV-A', total: 100, fee: 5, delivery: 0, sellerPayout: 95, paidAt: at('2026-11-24T10:00:00Z') });
    const b = order({ id: 'b', number: 'GV-B', total: 50, fee: 0, delivery: 0, sellerPayout: 50, paidAt: at('2026-11-24T08:00:00Z') });
    const entries = composeLedger([a, b], []);
    expect(entries.map(e => [e.order_number, e.balance])).toEqual([
      ['GV-B', 50],
      ['GV-A', 150],
    ]);
  });

  it('shows a rate that isn’t whole with one decimal', () => {
    const o = order({ id: 'o1', number: 'GV-1', total: 300_000, fee: 15_500, delivery: 0, sellerPayout: 284_500, payoutStatus: 'paid', payoutPaidAt: at('2026-11-26T12:00:00Z') });
    expect(composeLedger([o], []).find(e => e.kind === 'platform_fee')!.detail).toBe('Fee earned · 5.2%');
  });

  it('keeps kobo exact', () => {
    const a = order({ id: 'a', number: 'GV-A', total: 0.1, paidAt: at('2026-11-24T10:00:00Z') });
    const b = order({ id: 'b', number: 'GV-B', total: 0.2, paidAt: at('2026-11-24T11:00:00Z') });
    expect(composeLedger([a, b], []).map(e => e.balance)).toEqual([0.1, 0.3]);
  });

  it('never-paid orders add nothing', () => {
    expect(composeLedger([order({ id: 'o', number: 'GV-0', paidAt: null })], [])).toEqual([]);
  });
});

describe('filters, counts and stats', () => {
  const orders = [
    order({ id: 'o1', number: 'GV-21044', payReference: 'GB-T-9P3R', paidAt: at('2026-12-02T15:42:00Z') }),
    order({ id: 'o2', number: 'GV-20972', payoutStatus: 'paid', payoutBatchId: 'b1', paidAt: at('2026-11-30T09:00:00Z') }),
  ];
  const batches: BatchFact[] = [
    { id: 'b1', reference: 'PO-20261202-111111', amount: 494_000, charges: 0, paidAt: at('2026-12-02T17:00:00Z'), sellerName: 'TechSwap', orders: [{ id: 'o2', number: 'GV-20972' }] },
  ];
  const entries = composeLedger(orders, batches);

  it('filters by group and searches order numbers and references', () => {
    expect(filterLedger(entries, 'in').map(e => e.order_number)).toEqual(['GV-20972', 'GV-21044']);
    expect(filterLedger(entries, 'out').map(e => e.kind)).toEqual(['payout']);
    expect(filterLedger(entries, 'fees').map(e => e.kind)).toEqual(['platform_fee', 'delivery_fee']);
    expect(filterLedger(entries, 'all', 'gb-t-9p3r').map(e => e.order_number)).toEqual(['GV-21044']);
    expect(filterLedger(entries, 'all', 'PO-20261202').length).toBe(3);
    expect(ledgerCounts(entries)).toEqual({ all: 5, in: 2, out: 1, fees: 2 });
  });

  it('in escrow now is the last balance; money in today and fees this month use Lagos days', () => {
    const now = at('2026-12-02T20:00:00Z'); // 9 pm Lagos
    const s = ledgerStats(entries, orders, now);
    expect(s.in_escrow).toBe(527_000);
    expect(s.orders_waiting).toBe(1);
    expect(s.payments_today).toBe(1);
    expect(s.money_in_today).toBe(527_000);
    expect(s.fees_this_month).toBe(33_000);
    expect(ordersInEscrow(orders).map(o => o.id)).toEqual(['o1']);
  });
});

describe('Lagos days', () => {
  it('a payment at 11:30 pm UTC is the next day in Lagos', () => {
    expect(lagosDay(at('2026-11-24T23:30:00Z'))).toBe('2026-11-25');
    expect(lagosStamp('2026-11-24T17:00:00.000Z')).toBe('2026-11-24 18:00');
  });

  it('the week starts Monday 00:00 Lagos; the month on the 1st', () => {
    // Wed Dec 2, 2026 → Mon Nov 30 00:00 Lagos = Nov 29 23:00 UTC.
    expect(lagosWeekStart(at('2026-12-02T12:00:00Z')).toISOString()).toBe('2026-11-29T23:00:00.000Z');
    // Sunday late in Lagos still belongs to the week that started the Monday before.
    expect(lagosWeekStart(at('2026-12-06T22:30:00Z')).toISOString()).toBe('2026-11-29T23:00:00.000Z');
    // Sunday 11:30 pm UTC is Monday in Lagos: a new week.
    expect(lagosWeekStart(at('2026-12-06T23:30:00Z')).toISOString()).toBe('2026-12-06T23:00:00.000Z');
    expect(lagosMonthStart(at('2026-12-02T12:00:00Z')).toISOString()).toBe('2026-11-30T23:00:00.000Z');
  });

  it('lastDays ends today', () => {
    expect(lastDays(at('2026-12-02T12:00:00Z'), 3)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
  });
});

describe('ledgerCsv', () => {
  it('writes a header and one line per entry with In / Out split and the balance', () => {
    const entries = composeLedger(
      [order({ id: 'o1', number: 'GV-1', refundedAt: at('2026-11-25T10:00:00Z'), refundTo: 'card', refundReference: 'PSR-1' })],
      []
    ).reverse();
    const lines = ledgerCsv(entries).trimEnd().split('\r\n');
    expect(lines[0]).toBe('Time (Lagos),Entry,Detail,Order,More orders,Reference,In,Out,Balance');
    expect(lines[1]).toBe('2026-11-25 11:00,Refund,Back through Paystack,GV-1,,PSR-1,,527000.00,0.00');
    expect(lines[2]).toBe('2026-11-24 10:00,Payment in,card,GV-1,,GB-T-AAA,527000.00,,527000.00');
  });

  it('quotes commas and quotes, and stops spreadsheets running text as a formula', () => {
    expect(csvCell('Omo Tech, Ikeja')).toBe('"Omo Tech, Ikeja"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+234')).toBe("'+234");
    expect(csvCell('@sum')).toBe("'@sum");
    expect(csvCell(null)).toBe('');
    expect(csvCell(-1000)).toBe('-1000.00');
  });

  it('puts the number of extra orders on a payout line', () => {
    const o1 = order({ id: 'o1', number: 'GV-1', payoutStatus: 'paid', payoutBatchId: 'b1', fee: 0, delivery: 0 });
    const o2 = order({ id: 'o2', number: 'GV-2', payoutStatus: 'paid', payoutBatchId: 'b1', fee: 0, delivery: 0 });
    const b: BatchFact = { id: 'b1', reference: 'PO-1', amount: 1_000, charges: 0, paidAt: at('2026-11-25T17:00:00Z'), sellerName: 'Seller', orders: [{ id: 'o1', number: 'GV-1' }, { id: 'o2', number: 'GV-2' }] };
    const csv = ledgerCsv(composeLedger([o1, o2], [b]).filter(e => e.kind === 'payout'));
    expect(csv.split('\r\n')[1]).toBe('2026-11-25 18:00,Payout,Seller,GV-1,1,PO-1,,1000.00,1053000.00');
  });
});

describe('daySide: our ledger for one day (reconciliation)', () => {
  it('splits payments by method and totals payouts and refunds', () => {
    const orders = [
      order({ id: 'c', number: 'GV-C', method: 'card', total: 100, paidAt: at('2026-11-25T09:00:00Z') }),
      order({ id: 't', number: 'GV-T', method: 'bank_transfer', total: 200, paidAt: at('2026-11-25T10:00:00Z') }),
      order({ id: 'w', number: 'GV-W', method: 'wallet', total: 300, paidAt: at('2026-11-25T11:00:00Z') }),
      order({ id: 'u', number: 'GV-U', method: 'ussd', total: 400, paidAt: at('2026-11-24T22:30:00Z') }), // Nov 24, 11:30 pm Lagos
      order({ id: 'r', number: 'GV-R', method: 'card', total: 50, paidAt: at('2026-11-20T09:00:00Z'), refundedAt: at('2026-11-25T12:00:00Z'), refundTo: 'card' }),
    ];
    const entries = composeLedger(orders, []);
    const side = daySide(entries, '2026-11-25', new Map(orders.map(o => [o.id, o.method])));
    expect(side.payments.card).toEqual({ count: 1, amount: 100 });
    expect(side.payments.bank_transfer).toEqual({ count: 1, amount: 200 });
    expect(side.payments.wallet).toEqual({ count: 1, amount: 300 });
    expect(side.payments.ussd).toEqual({ count: 0, amount: 0 });
    expect(side.through_paystack).toEqual({ count: 2, amount: 300 });
    expect(side.refunds).toEqual({ count: 1, amount: 50 });
    expect(side.payouts).toEqual({ count: 0, amount: 0 });
  });
});

describe('previewAfterCharges: the next run’s amount (same rule as the 6 pm run)', () => {
  it('takes charges oldest first, whole, only while something is left', () => {
    expect(previewAfterCharges(10_000, [2_000, 3_000])).toEqual({ amount: 5_000, charges: 5_000 });
    // 9,000 would leave nothing: it waits; the later 1,000 still fits.
    expect(previewAfterCharges(8_000, [9_000, 1_000])).toEqual({ amount: 7_000, charges: 1_000 });
    // A charge equal to what's left would leave ₦0: it waits too.
    expect(previewAfterCharges(5_000, [5_000])).toEqual({ amount: 5_000, charges: 0 });
    expect(previewAfterCharges(5_000, [0, -10])).toEqual({ amount: 5_000, charges: 0 });
  });
});

describe('Paystack keys and methods', () => {
  it('reads the mode from the secret key prefix', () => {
    expect(paystackModeOf('sk_live_abc')).toBe('live');
    expect(paystackModeOf('sk_test_abc')).toBe('test');
    expect(paystackModeOf('')).toBe('not_set');
    expect(paystackModeOf('pk_live_abc')).toBe('not_set');
  });

  it('shows only the kind of key and its last 4 characters', () => {
    expect(maskKey('sk_test_0123456789abcdef3f0b')).toBe('sk_test_••••3f0b');
    expect(maskKey('pk_live_0123456789abcdefa91c')).toBe('pk_live_••••a91c');
    expect(maskKey('')).toBeNull();
    // Too short to show any of it safely.
    expect(maskKey('sk_test_abc')).toBe('sk_test_••••');
    expect(maskKey('whatever-key-1234')).toBe('••••1234');
  });

  it('maps Paystack channels and our payment methods', () => {
    expect(payMethodOf('card')).toBe('card');
    expect(payMethodOf('bank_transfer')).toBe('bank_transfer');
    expect(payMethodOf('dedicated_nuban')).toBe('other');
    expect(payMethodOf('bank')).toBe('bank_transfer');
    expect(payMethodOf('USSD')).toBe('ussd');
    expect(payMethodOf('wallet')).toBe('wallet');
    expect(payMethodOf(null)).toBe('other');
  });

  it('names a refund after its order', () => {
    expect(refundCode('GV-20840')).toBe('RF-20840');
    expect(refundCode('GB-MIG2K1-AB12')).toBe('RF-MIG2K1-AB12');
  });
});
