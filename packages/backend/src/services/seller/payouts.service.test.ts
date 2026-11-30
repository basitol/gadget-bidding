/**
 * The pure parts of the seller payout service. The 6 pm run itself (batches, locks, charges,
 * Paystack transfers) runs against Postgres in the payment E2E harness.
 */

jest.mock('../../config/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('../wallet/wallet.service', () => ({ sellerPayoutsLive: () => false }));
jest.mock('../payment/paystack.service', () => ({}));
jest.mock('../notification/notification.service', () => ({ createNotification: async () => undefined }));
jest.mock('../notification/email.service', () => ({ sendEmail: async () => false }));
jest.mock('../buyer/sellerSummary.service', () => ({ sellerCode: () => 'CV-0000' }));
jest.mock('./payoutAccount.service', () => ({ namesMatch: () => true }));

import { blockedOf, isPayoutReference } from './payouts.service';

describe('isPayoutReference: which Paystack transfer webhooks settle a 6 pm payout', () => {
  it('matches our PO-<Lagos date>-<hex> references in any case (Paystack echoes them lower-cased)', () => {
    expect(isPayoutReference('PO-20261127-7F3A2C')).toBe(true);
    expect(isPayoutReference('po-20261127-7f3a2c')).toBe(true);
  });

  it('does not match wallet withdrawals (po_…), which settle through the wallet instead', () => {
    expect(isPayoutReference('po_3f2a9c1b7e5d4a6b8c9d0e1f2a3b4c5d')).toBe(false);
  });

  it('does not match anything else', () => {
    for (const ref of ['PAY-1b2c', 'PO-2026112-7F3A2C', 'PO-20261127-7F3A2', 'PO-20261127-7F3A2X', 'xPO-20261127-7F3A2C', '']) {
      expect(isPayoutReference(ref)).toBe(false);
    }
    expect(isPayoutReference(undefined)).toBe(false);
    expect(isPayoutReference(12345)).toBe(false);
  });
});

describe('blockedOf: why a seller can’t be paid at the next 6 pm', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const ready = {
    twoFactorEnabled: true,
    payoutsPausedUntil: null as Date | null,
    payoutBankCode: '058',
    payoutBankName: 'GTBank',
    payoutAccountNumber: '0123456789',
    payoutAccountName: 'Ade Phones Ltd',
  };

  it('nothing, when the account is saved, 2-step is on and there is no pause', () => {
    expect(blockedOf(ready, now)).toBeNull();
  });

  it('asks for a payout account first (any part missing)', () => {
    for (const missing of ['payoutBankCode', 'payoutAccountNumber', 'payoutAccountName'] as const) {
      expect(blockedOf({ ...ready, [missing]: null }, now)?.code).toBe('PAYOUT_ACCOUNT_REQUIRED');
    }
    // The bank name is only for display: the code is what Paystack needs.
    expect(blockedOf({ ...ready, payoutBankName: null }, now)).toBeNull();
  });

  it('then asks for 2-step sign-in', () => {
    expect(blockedOf({ ...ready, twoFactorEnabled: false }, now)?.code).toBe('TWO_STEP_REQUIRED');
    expect(blockedOf({ ...ready, payoutAccountNumber: null, twoFactorEnabled: false }, now)?.code).toBe(
      'PAYOUT_ACCOUNT_REQUIRED'
    );
  });

  it('then says when a pause after an account change ends: the first 6 pm after it', () => {
    const blocked = blockedOf({ ...ready, payoutsPausedUntil: new Date('2026-12-07T10:00:00Z') }, now);
    expect(blocked?.code).toBe('PAYOUTS_PAUSED');
    expect(blocked?.resumes_at).toBe('2026-12-07T17:00:00.000Z');
    expect(blocked?.message).toMatch(/Dec 7/);
  });

  it('no longer counts a pause that has ended', () => {
    expect(blockedOf({ ...ready, payoutsPausedUntil: new Date('2026-11-30T10:00:00Z') }, now)).toBeNull();
  });
});
