/**
 * The Paystack boundary: naira ↔ kobo and webhook signatures. axios is mocked: nothing is sent.
 * Money is Decimal(15,2) naira everywhere else; kobo only exists here, always Math.round(n * 100)
 * (CONSTRAINTS › Money), because amounts like 0.29 * 100 are 28.999… in floating point.
 */

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...args: unknown[]) => mockPost(...args), get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import crypto from 'crypto';
import config from '../../config';
import {
  chargeBankTransfer,
  chargeUssd,
  initializePayment,
  initiateTransfer,
  paymentState,
  verifyPayment,
  verifyWebhookSignature,
} from './paystack.service';

/** The `amount` field of the last body POSTed to Paystack. */
const sentKobo = () => mockPost.mock.calls[mockPost.mock.calls.length - 1][1].amount;

beforeEach(() => {
  mockPost.mockResolvedValue({
    data: { status: true, data: { authorization_url: 'https://checkout.test/x', access_code: 'x', reference: 'x', transfer_code: 'TRF_x' } },
  });
});

describe('naira → kobo on every charge and transfer', () => {
  // 0.29 * 100 === 28.999999999999996 and 80000.29 * 100 === 8000028.999999999 in JavaScript.
  const cases: Array<[number, number]> = [
    [0.29, 29],
    [19.99, 1999],
    [1234.56, 123456],
    [80000.29, 8000029],
    [148500.35, 14850035],
    [5000, 500000],
  ];

  it.each(cases)('card checkout: ₦%p is sent as %p kobo', async (naira, kobo) => {
    await initializePayment('buyer@example.test', naira, 'user-1');
    expect(sentKobo()).toBe(kobo);
  });

  it.each(cases)('seller payout transfer: ₦%p is sent as %p kobo', async (naira, kobo) => {
    await initiateTransfer('RCP_x', naira, 'po-20261130-abcdef');
    expect(sentKobo()).toBe(kobo);
  });

  it.each(cases)('pay by bank transfer: ₦%p is sent as %p kobo', async (naira, kobo) => {
    mockPost.mockResolvedValueOnce({
      data: { status: true, data: { status: 'pending_bank_transfer', account_number: '0123456789', reference: 'r' } },
    });
    await chargeBankTransfer('buyer@example.test', naira, new Date('2026-12-01T00:00:00Z'), {});
    expect(sentKobo()).toBe(kobo);
  });

  it.each(cases)('pay by USSD: ₦%p is sent as %p kobo', async (naira, kobo) => {
    mockPost.mockResolvedValueOnce({ data: { status: true, data: { status: 'pay_offline', ussd_code: '*737*000*1#', reference: 'r' } } });
    await chargeUssd('buyer@example.test', naira, '737', {});
    expect(sentKobo()).toBe(kobo);
  });

  it('always sends whole kobo', async () => {
    for (const kobo of [1, 7, 29, 57, 115, 1001, 4999, 10_001, 199_999, 8_000_029]) {
      await initiateTransfer('RCP_x', kobo / 100, 'po-20261130-abcdef');
      expect(Number.isInteger(sentKobo())).toBe(true);
      expect(sentKobo()).toBe(kobo);
    }
  });

  it('sends the payout reference and recipient untouched', async () => {
    await initiateTransfer('RCP_abc', 100, 'po-20261130-7f3a2c', 'Gadgets Bidding payout PO-20261130-7F3A2C');
    expect(mockPost).toHaveBeenLastCalledWith(
      'https://api.paystack.co/transfer',
      expect.objectContaining({ recipient: 'RCP_abc', reference: 'po-20261130-7f3a2c', source: 'balance' }),
      expect.anything()
    );
  });
});

describe('kobo → naira on what Paystack reports', () => {
  it('verifyPayment divides by 100', async () => {
    mockGet.mockResolvedValueOnce({ data: { status: true, data: { status: 'success', amount: 8000029, currency: 'NGN' } } });
    await expect(verifyPayment('PAY-1')).resolves.toMatchObject({ status: true, amount: 80000.29 });
  });

  it('paymentState divides by 100 and maps the status', async () => {
    mockGet.mockResolvedValueOnce({ data: { status: true, data: { status: 'success', amount: 2999 } } });
    await expect(paymentState('PAY-2')).resolves.toMatchObject({ state: 'paid', amount: 29.99 });
    mockGet.mockResolvedValueOnce({ data: { status: true, data: { status: 'reversed', amount: 2999 } } });
    await expect(paymentState('PAY-3')).resolves.toMatchObject({ state: 'failed' });
    mockGet.mockResolvedValueOnce({ data: { status: true, data: { status: 'ongoing' } } });
    await expect(paymentState('PAY-4')).resolves.toMatchObject({ state: 'pending', amount: 0 });
  });

  it('a failed verification is not a payment', async () => {
    mockGet.mockResolvedValueOnce({ data: { status: true, data: { status: 'failed', amount: 500000 } } });
    await expect(verifyPayment('PAY-5')).resolves.toMatchObject({ status: false, amount: 0 });
  });
});

describe('verifyWebhookSignature (x-paystack-signature, HMAC-SHA512 of the raw body)', () => {
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'PAY-1', amount: 500000 } });
  const sign = (body: string, key = config.paystack.secretKey) => crypto.createHmac('sha512', key).update(body).digest('hex');

  it('runs with the dummy test key, never a real one', () => {
    expect(config.paystack.secretKey).toBe('sk_test_unit_dummy');
  });

  it('accepts the signature Paystack would send', () => {
    expect(verifyWebhookSignature(payload, sign(payload))).toBe(true);
  });

  it('refuses a changed body, another key, a truncated or missing signature', () => {
    expect(verifyWebhookSignature(payload.replace('500000', '900000'), sign(payload))).toBe(false);
    expect(verifyWebhookSignature(payload, sign(payload, 'sk_test_someone_else'))).toBe(false);
    expect(verifyWebhookSignature(payload, sign(payload).slice(0, 64))).toBe(false);
    expect(verifyWebhookSignature(payload, '')).toBe(false);
  });

  it('refuses everything when no secret key is set', () => {
    const key = config.paystack.secretKey;
    config.paystack.secretKey = '';
    try {
      expect(verifyWebhookSignature(payload, sign(payload, key))).toBe(false);
    } finally {
      config.paystack.secretKey = key;
    }
  });
});
