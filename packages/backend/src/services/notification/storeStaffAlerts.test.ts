/**
 * The store's alerts reach its staff too (BUGS 2026-12-02): live through the store's socket room and
 * on their phones, when the store's switches allow; never the money ones or the owner's own.
 */
const mockQuery = jest.fn();
const mockEmitToUser = jest.fn();
const mockEmitToStore = jest.fn();
const mockSendToUser = jest.fn();
const mockSendToUsers = jest.fn();

jest.mock('../../config/database', () => ({ query: (...a: unknown[]) => mockQuery(...a) }));
jest.mock('../socket/socket.service', () => ({
  emitToUser: (...a: unknown[]) => mockEmitToUser(...a),
  emitToStore: (...a: unknown[]) => mockEmitToStore(...a),
}));
jest.mock('./push.service', () => ({
  sendToUser: (...a: unknown[]) => mockSendToUser(...a),
  sendToUsers: (...a: unknown[]) => mockSendToUsers(...a),
}));
jest.mock('./sms.service', () => ({ sendSMS: jest.fn() }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { createNotification } from './notification.service';
import { isStoreWorkAlert } from './sellerAlertKinds';

const OWNER = 'owner-1';
const prefs = (over: Record<string, unknown> = {}) => ({ channels: { push: true, email: false, sms: false }, ...over });

/** Answer the service's SQL: the insert, the recipient's prefs and role, the store's signed-in staff. */
const answer = (role: string, notificationPrefs: Record<string, unknown> = prefs()) =>
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO notifications')) return [{ id: 'n1' }];
    if (sql.includes('SELECT notification_prefs, role')) return [{ notification_prefs: notificationPrefs, role }];
    if (sql.includes('FROM store_staff')) return [{ user_id: 'staff-1' }, { user_id: 'staff-2' }];
    return [];
  });

const settle = () => new Promise(r => setTimeout(r, 0));

describe('the store’s alerts reach its staff', () => {
  it('a sale: live to the store room and pushed to each signed-in staff member', async () => {
    answer('seller');
    await createNotification(OWNER, 'payment_received', 'Sold! iPhone 13 went for ₦250,000', 'The buyer has paid.', { kind: 'sold', orderId: 'o1' });
    await settle();
    expect(mockEmitToUser).toHaveBeenCalledWith(OWNER, 'notification', expect.objectContaining({ id: 'n1' }));
    expect(mockEmitToStore).toHaveBeenCalledWith(OWNER, 'notification', expect.objectContaining({ id: 'n1', type: 'payment_received' }));
    expect(mockSendToUsers).toHaveBeenCalledWith(
      ['staff-1', 'staff-2'],
      expect.objectContaining({ title: 'Sold! iPhone 13 went for ₦250,000', data: expect.objectContaining({ kind: 'sold', notificationId: 'n1' }) })
    );
  });

  it('a new bid and a hub update go too', async () => {
    answer('seller');
    await createNotification(OWNER, 'listing_bid', 'New bid', 'Now ₦210,000', { kind: 'new_bid', auctionId: 'a1' });
    await createNotification(OWNER, 'fulfillment_updated', "Didn't pass hub inspection", '…', { kind: 'order', orderId: 'o1' });
    await settle();
    expect(mockEmitToStore).toHaveBeenCalledTimes(2);
    expect(mockSendToUsers).toHaveBeenCalledTimes(2);
  });

  it('payouts stay with the owner', async () => {
    answer('seller');
    await createNotification(OWNER, 'system', 'Payout sent', '₦235,094 is on its way.', { kind: 'payout' });
    await settle();
    expect(mockEmitToStore).not.toHaveBeenCalled();
    expect(mockSendToUsers).not.toHaveBeenCalled();
  });

  it('the store’s switch off: still live, no phone buzz', async () => {
    answer('seller', prefs({ sales: false }));
    await createNotification(OWNER, 'payment_received', 'Sold!', 'The buyer has paid.', { kind: 'sold', orderId: 'o1' });
    await settle();
    expect(mockEmitToStore).toHaveBeenCalled();
    expect(mockSendToUsers).not.toHaveBeenCalled();
  });

  it('a buyer’s alerts never go to anyone else', async () => {
    answer('bidder');
    await createNotification('buyer-1', 'order_shipped', 'On its way', '…', { kind: 'order', orderId: 'o1' });
    await settle();
    expect(mockEmitToStore).not.toHaveBeenCalled();
  });
});

describe('isStoreWorkAlert', () => {
  it.each([
    ['payment_received', { kind: 'sold' }, true],
    ['listing_bid', {}, true],
    ['fulfillment_updated', { kind: 'order' }, true],
    ['dispute_opened', { kind: 'case', disputeId: 'd1' }, true],
    ['auction_created', {}, true],
    ['system', { kind: 'payout' }, false],
    ['system', { kind: 'payout_account' }, false],
    ['payout_sent', {}, false],
    ['support_message', {}, false],
    ['seller_application', {}, false],
    ['system', {}, false],
  ])('%s %j → %s', (type, data, expected) => {
    expect(isStoreWorkAlert(type, data)).toBe(expected);
  });
});
