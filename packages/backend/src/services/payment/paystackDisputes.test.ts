import { chargebackOutcome, readChargeback, readRefundEvent } from './paystackDisputes.service';

describe('Paystack refund events', () => {
  it('reads the charge reference, refund id and status', () => {
    expect(
      readRefundEvent('refund.failed', { status: 'failed', transaction_reference: 'GB-REF-1', id: 991, amount: '5360000' })
    ).toEqual({ reference: 'GB-REF-1', refundId: '991', status: 'failed' });
  });

  it('falls back to the nested transaction and the event name', () => {
    expect(readRefundEvent('refund.processed', { transaction: { reference: 'GB-REF-2' } })).toEqual({
      reference: 'GB-REF-2',
      refundId: null,
      status: 'processed',
    });
  });

  it('has no reference when Paystack sends none', () => {
    expect(readRefundEvent('refund.failed', { status: 'failed' }).reference).toBeNull();
  });
});

describe('Paystack chargebacks', () => {
  const open = {
    id: 358950,
    status: 'awaiting-merchant-feedback',
    resolution: null,
    due_at: '2026-12-09T12:00:00.000Z',
    transaction: { reference: 'GB-REF-3', amount: 5360000 },
  };

  it('reads the dispute and the charge it is about', () => {
    expect(readChargeback(open)).toEqual({
      id: '358950',
      reference: 'GB-REF-3',
      status: 'awaiting-merchant-feedback',
      resolution: null,
      dueAt: '2026-12-09T12:00:00.000Z',
    });
  });

  it('is open until resolved', () => {
    expect(chargebackOutcome(readChargeback(open))).toBe('open');
  });

  it('is won when the bank declines the claim, lost otherwise', () => {
    expect(chargebackOutcome({ status: 'resolved', resolution: 'declined' })).toBe('won');
    expect(chargebackOutcome({ status: 'resolved', resolution: 'merchant-accepted' })).toBe('lost');
    // Resolved with no resolution given: treat as lost so the team checks it.
    expect(chargebackOutcome({ status: 'resolved', resolution: null })).toBe('lost');
  });
});
