/**
 * Deleting an account (auth.service › accountDeletionBlocker / eraseAccount / deleteAccount, and
 * admin/accountDeletion.service › adminDeleteAccount). Sellers: refused while a sale is unpaid, on its
 * way or not yet paid out; once clear, the store goes with the account (staff off the team and signed
 * out, listings waiting for our check withdrawn, followers gone). Our team: Super admin only, a note of
 * how they asked, "Confirm it's you", the same checks, then an email to the old address.
 *
 * The database is mocked: order counts are answered by the shape of their `where`.
 */
import type { Request } from 'express';

type Counts = {
  unpaid: number;
  inFlight: number;
  saleUnpaid: number;
  saleInFlight: number;
  payoutOwed: number;
  disputes: number;
  bids: number;
  listings: number;
};

let counts: Counts;
let mockDb: any;
const mockDisconnect = jest.fn();
const mockDeletedEmail = jest.fn(async (_to: string, _i: { firstName: string }) => true);
const mockAudit = jest.fn(async (_e: any) => undefined);
const mockAuditSafe = jest.fn();
const mockReauth = jest.fn(async (..._args: any[]) => undefined);

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_target, key) => mockDb?.[key] }),
}));
jest.mock('./reauth.service', () => {
  class ReauthError extends Error {}
  return { ReauthError, requireReauth: (...args: any[]) => mockReauth(...args) };
});
jest.mock('../notification/email.service', () => ({
  sendOTPEmail: async () => true,
  sendPasswordResetEmail: async () => true,
  sendAccountExistsEmail: async () => true,
  sendEmail: async () => true,
  sendAccountDeletedEmail: (to: string, i: { firstName: string }) => mockDeletedEmail(to, i),
}));
jest.mock('../notification/sms.service', () => ({ sendOTPSMS: async () => true }));
jest.mock('../notification/notification.service', () => ({ createNotification: async () => undefined }));
jest.mock('../audit/audit.service', () => ({
  recordAuditEvent: (e: any) => mockAudit(e),
  recordAuditEventSafe: (e: any) => mockAuditSafe(e),
}));
jest.mock('../socket/socket.service', () => ({ disconnectUser: (id: string) => mockDisconnect(id) }));
jest.mock('../seller/privateFiles.service', () => ({ deletePrivateFile: async () => undefined }));
jest.mock('../admin/people.service', () => {
  class PeopleError extends Error {
    constructor(
      message: string,
      public status = 400
    ) {
      super(message);
    }
  }
  return { PeopleError };
});
jest.mock('../../utils/password', () => ({
  hashPassword: async (pw: string) => `hash:${pw}`,
  comparePassword: async () => false,
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { deleteAccount } from './auth.service';
import { adminDeleteAccount } from '../admin/accountDeletion.service';

const SELLER = 'seller-1';

/** A model whose every method is a recorded no-op. */
const quietModel = () =>
  new Proxy({} as Record<string, jest.Mock>, {
    get: (t, method: string) =>
      (t[method] ??= jest.fn(async () =>
        method === 'count' ? 0 : method === 'findMany' ? [] : /Many$/.test(method) ? { count: 0 } : method.startsWith('find') ? null : {}
      )),
  });

/** Which order count this is, from its `where`. */
const orderCount = async ({ where }: { where: any }) => {
  if (where.buyerId) return where.paymentStatus === 'pending' ? counts.unpaid : counts.inFlight;
  if (where.payoutStatus) return counts.payoutOwed;
  return where.paymentStatus === 'pending' ? counts.saleUnpaid : counts.saleInFlight;
};

const makeDb = (user: Record<string, unknown>) => {
  const db: Record<string, any> = {
    user: quietModel(),
    order: quietModel(),
    dispute: quietModel(),
    bid: quietModel(),
    auction: quietModel(),
    storeStaff: quietModel(),
    gadget: quietModel(),
  };
  // By id: the account. By phone (makeSyntheticPhone looking for a free number): none taken.
  db.user.findUnique.mockImplementation(async ({ where }: { where: any }) => (where.id ? user : null));
  db.order.count.mockImplementation(orderCount);
  db.dispute.count.mockImplementation(async () => counts.disputes);
  db.bid.count.mockImplementation(async () => counts.bids);
  db.auction.count.mockImplementation(async () => counts.listings);
  // Two staff who joined, one invite not accepted, one already deleted, and a row that points at a
  // buyer's account (never wiped through a store).
  db.storeStaff.findMany.mockImplementation(async () => [
    { userId: 'staff-a', user: { role: 'staff', deletedAt: null } },
    { userId: 'staff-b', user: { role: 'staff', deletedAt: null } },
    { userId: null, user: null },
    { userId: 'staff-gone', user: { role: 'staff', deletedAt: new Date() } },
    { userId: 'buyer-x', user: { role: 'bidder', deletedAt: null } },
  ]);
  db.gadget.updateMany.mockImplementation(async () => ({ count: 2 }));
  db.$transaction = jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops));
  return new Proxy(db, { get: (t, key: string) => (key in t ? t[key] : (t[key] = quietModel())) });
};

const seller = { id: SELLER, role: 'seller', email: 'shop@example.com', fullName: 'Ada Obi', deletedAt: null, wallet: { balance: 0 } };
const proof = { token: 'reauth', sid: 'sid' };

beforeEach(() => {
  counts = { unpaid: 0, inFlight: 0, saleUnpaid: 0, saleInFlight: 0, payoutOwed: 0, disputes: 0, bids: 0, listings: 0 };
  mockDb = makeDb(seller);
  [mockDisconnect, mockDeletedEmail, mockAudit, mockAuditSafe, mockReauth].forEach(m => m.mockClear());
});

describe('a seller deleting their own account (Store › Delete my account)', () => {
  it.each([
    ['saleUnpaid', 'A buyer still has to pay for one of your sales.'],
    ['saleInFlight', "You have an order that isn't finished yet."],
    ['payoutOwed', 'Money from a sale is still waiting to be paid to you.'],
    ['listings', 'You have a listing that is live or coming up.'],
  ] as const)('is refused while %s', async (key, message) => {
    counts[key] = 1;
    await expect(deleteAccount(SELLER, proof)).rejects.toThrow(message);
    expect(mockDb.user.update).not.toHaveBeenCalled();
    expect(mockDb.storeStaff.deleteMany).not.toHaveBeenCalled();
  });

  it('counts payouts being sent and held as money still owed', async () => {
    await deleteAccount(SELLER, proof);
    const owed = mockDb.order.count.mock.calls.map((c: any[]) => c[0].where).find((w: any) => w.payoutStatus);
    expect(owed).toEqual({ sellerId: SELLER, payoutStatus: { in: ['ready', 'sending', 'held'] } });
  });

  it('takes the store with it: staff accounts deleted, pending listings withdrawn, followers gone', async () => {
    await expect(deleteAccount(SELLER, proof)).resolves.toEqual({ deleted: true });

    const wiped = mockDb.user.update.mock.calls.map((c: any[]) => c[0]);
    expect(wiped.map((u: any) => u.where.id).sort()).toEqual([SELLER, 'staff-a', 'staff-b']);
    for (const u of wiped) {
      expect(u.data).toEqual(expect.objectContaining({ fullName: 'Deleted user', email: null, isActive: false, deletedAt: expect.any(Date) }));
    }
    // Each gets its own made-up phone number (the column is unique).
    expect(new Set(wiped.map((u: any) => u.data.phoneNumber)).size).toBe(3);
    expect(wiped.find((u: any) => u.where.id === SELLER).data.payoutAccountNumber).toBeNull();

    expect(mockDb.storeStaff.deleteMany).toHaveBeenCalledWith({ where: { sellerId: SELLER } });
    for (const id of ['staff-a', 'staff-b']) {
      expect(mockDb.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId: id }, data: { isRevoked: true } });
    }
    expect(mockDisconnect.mock.calls.map(c => c[0])).toEqual(['staff-a', 'staff-b']);
    expect(mockDb.gadget.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { sellerId: SELLER, status: 'pending' }, data: expect.objectContaining({ status: 'rejected' }) })
    );
    expect(mockDb.follow.deleteMany).toHaveBeenCalledWith({ where: { OR: [{ followerId: SELLER }, { sellerId: SELLER }] } });
    expect(mockAuditSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'account_deleted',
        resourceId: SELLER,
        changes: { by: 'self', staff_removed: 5, staff_accounts_deleted: 2, listings_withdrawn: 2 },
      })
    );
    expect(mockAuditSafe).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'account_deleted', resourceId: 'staff-a', changes: { by: 'store_deleted', store_id: SELLER } })
    );
  });

  it('leaves a buyer’s other data alone when a buyer deletes (no store, no staff)', async () => {
    mockDb = makeDb({ ...seller, role: 'bidder' });
    mockDb.storeStaff.findMany.mockImplementation(async () => []);
    await deleteAccount(SELLER, proof);
    expect(mockDb.user.update).toHaveBeenCalledTimes(1);
    expect(mockDisconnect).not.toHaveBeenCalled();
  });

  it('still needs "Confirm it\'s you"', async () => {
    mockReauth.mockRejectedValueOnce(new Error('Confirm it’s you again.'));
    await expect(deleteAccount(SELLER, proof)).rejects.toThrow('Confirm it’s you again.');
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });
});

describe('our team deleting an account someone asked us to delete', () => {
  const req = (over: { is_super?: boolean; body?: Record<string, unknown> } = {}) =>
    ({
      admin: { is_super: over.is_super ?? true },
      user: { user_id: 'admin-1', sid: 'admin-sid' },
      body: over.body ?? { reason: 'Emailed support from the account email on 2 Dec', reauth_token: 'admin-token' },
    }) as unknown as Request;

  it('is for Super admins only', async () => {
    await expect(adminDeleteAccount(req({ is_super: false }), SELLER)).rejects.toMatchObject({ status: 403 });
    expect(mockReauth).not.toHaveBeenCalled();
  });

  it('needs a note of how they asked', async () => {
    await expect(adminDeleteAccount(req({ body: { reason: 'asked', reauth_token: 't' } }), SELLER)).rejects.toThrow(
      'Say how they asked'
    );
  });

  it('asks the admin to confirm it’s them', async () => {
    await adminDeleteAccount(req(), SELLER);
    expect(mockReauth).toHaveBeenCalledWith('admin-1', { token: 'admin-token', sid: 'admin-sid' }, expect.any(String));
  });

  it('refuses team accounts, and accounts already deleted', async () => {
    mockDb = makeDb({ ...seller, role: 'admin' });
    await expect(adminDeleteAccount(req(), SELLER)).rejects.toThrow('Only buyer and seller accounts');
    mockDb = makeDb({ ...seller, deletedAt: new Date() });
    await expect(adminDeleteAccount(req(), SELLER)).rejects.toThrow('already deleted');
  });

  it('runs the same checks, worded for the team', async () => {
    counts.payoutOwed = 1;
    await expect(adminDeleteAccount(req(), SELLER)).rejects.toMatchObject({
      status: 409,
      message: 'We can’t delete it yet. Money from one of their sales is still waiting to be paid out.',
    });
    mockDb = makeDb({ ...seller, wallet: { balance: 2500 } });
    counts.payoutOwed = 0;
    await expect(adminDeleteAccount(req(), SELLER)).rejects.toThrow('They still have ₦2,500 in their wallet.');
    expect(mockDeletedEmail).not.toHaveBeenCalled();
  });

  it('deletes it, audits who and why, and emails the old address', async () => {
    await expect(adminDeleteAccount(req(), SELLER)).resolves.toEqual({ deleted: true, emailed: true });
    expect(mockDb.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: null }) }));
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'account_deleted',
        resourceId: SELLER,
        changes: expect.objectContaining({ by: 'team', role: 'seller', reason: 'Emailed support from the account email on 2 Dec' }),
      })
    );
    expect(mockDeletedEmail).toHaveBeenCalledWith('shop@example.com', { firstName: 'Ada' });
  });
});
