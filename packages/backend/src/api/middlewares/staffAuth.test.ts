/**
 * authenticate() with a store staff token: listing routes run as the store (owner's seller account,
 * with req.staff saying who), owner-only routes are refused and audited, removed staff are signed out.
 */
import { EventEmitter } from 'events';
import type { NextFunction, Request, Response } from 'express';

const mockSessionRow = jest.fn();
const mockStaffFind = jest.fn();
const mockAudit = jest.fn();

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: {
    // authenticate() reads the account and its session in one query (services/auth/sessionUser.ts).
    $queryRaw: (...a: unknown[]) => Promise.resolve([mockSessionRow(...a)].filter(Boolean)),
    user: { update: () => Promise.resolve() },
    refreshToken: { update: () => Promise.resolve() },
    storeStaff: { findUnique: (...a: unknown[]) => mockStaffFind(...a) },
  },
}));
jest.mock('../../services/audit/audit.service', () => ({
  recordAuditEventSafe: (...a: unknown[]) => mockAudit(...a),
}));
const mockRemovedMessage = jest.fn();
jest.mock('../../services/seller/staffActivity.service', () => ({
  removedFromStoreMessage: (...a: unknown[]) => mockRemovedMessage(...a),
}));

import { authenticate, optionalAuth, sellerOnly } from './auth.middleware';
import { generateAccessToken } from '../../utils/jwt';

const STAFF = 'aaaaaaaa-0000-4000-8000-000000000001';
const OWNER = 'bbbbbbbb-0000-4000-8000-000000000002';
const ROW = 'cccccccc-0000-4000-8000-000000000003';

const SID = 'dddddddd-0000-4000-8000-000000000004';
const token = generateAccessToken({ user_id: STAFF, phone_number: '+999000000201', role: 'staff', sid: SID });

const team = (over: Record<string, unknown> = {}) => ({
  id: ROW,
  fullName: 'Ifeoma Okeke',
  sellerId: OWNER,
  seller: { storeClosedAt: null, isActive: true, role: 'seller', phoneNumber: '+999000000102', ...over },
});

type Res = Response & { body?: any; statusCode: number };

const call = async (mw: typeof authenticate, method: string, url: string) => {
  const req = { method, originalUrl: url, url, headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  class FakeRes extends EventEmitter {
    statusCode = 200;
    body: any;
    status(code: number) {
      this.statusCode = code;
      return this;
    }
    json(body: unknown) {
      this.body = body;
      this.emit('finish');
      return this;
    }
  }
  const res = new FakeRes() as unknown as Res;
  let nexted = false;
  await new Promise<void>(resolve => {
    const next: NextFunction = () => {
      nexted = true;
      resolve();
    };
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const out = origJson(body);
      resolve();
      return out;
    }) as Res['json'];
    mw(req, res, next);
  });
  // Let the dynamic audit import settle.
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  return { req, res, nexted };
};

beforeEach(() => {
  mockSessionRow.mockReturnValue({
    id: STAFF,
    is_active: true,
    role: 'staff',
    email: 's@x.test',
    phone_number: '+999000000201',
    two_factor_enabled: false,
    active_stale: false,
    admin_role_id: null,
    admin_is_super: null,
    admin_permissions: null,
    session_id: SID,
    session_live: true,
    session_seen_stale: false,
  });
  mockStaffFind.mockResolvedValue(team());
});

describe('authenticate() for store staff', () => {
  it('a listing route runs as the store, and says which staff member', async () => {
    const { req, nexted } = await call(authenticate, 'POST', '/api/v1/gadgets');
    expect(nexted).toBe(true);
    expect(req.user).toMatchObject({ user_id: OWNER, role: 'seller', sid: SID });
    expect(req.staff).toEqual({ user_id: STAFF, staff_id: ROW, full_name: 'Ifeoma Okeke', store_id: OWNER });
    // Seller-only routes then let it through.
    const pass = jest.fn();
    sellerOnly(req, {} as Response, pass);
    expect(pass).toHaveBeenCalled();
  });

  it('a change made for the store is audited under the staff member once the response is sent', async () => {
    const { req, res } = await call(authenticate, 'POST', `/api/v1/seller/manage/${ROW}/end`);
    res.statusCode = 200;
    res.emit('finish');
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        userId: STAFF,
        action: 'store_staff_action',
        resourceType: 'store',
        resourceId: OWNER,
        changes: expect.objectContaining({ method: 'POST', status: 200, staff_id: ROW, staff_name: 'Ifeoma Okeke' }),
      })
    );
  });

  it('reading is not audited', async () => {
    await call(authenticate, 'GET', '/api/v1/seller/listings?tab=live');
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['PUT', '/api/v1/seller/payout-account'],
    ['POST', '/api/v1/wallet/withdraw'],
    ['GET', '/api/v1/seller/payouts'],
    ['POST', `/api/v1/cases/${ROW}/accept-refund`],
    ['PUT', '/api/v1/auth/2fa'],
    ['POST', '/api/v1/me/contact/start'],
    ['POST', '/api/v1/seller/close'],
    ['POST', '/api/v1/seller/store/staff'],
  ])('%s %s is refused: only the store owner', async (method, url) => {
    const { res, nexted } = await call(authenticate, method, url);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ success: false, error: 'Only the store owner can do this.', code: 'OWNER_ONLY' });
    // Filed under the store it was refused for, with who tried.
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: STAFF,
        action: 'store_staff_refused',
        resourceType: 'store',
        resourceId: OWNER,
        changes: expect.objectContaining({ code: 'OWNER_ONLY', status: 403, staff_id: ROW, staff_name: 'Ifeoma Okeke' }),
      })
    );
  });

  it('bidding is refused: not for store staff', async () => {
    const { res } = await call(authenticate, 'POST', '/api/v1/bids');
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('NOT_FOR_STAFF');
  });

  it('their own sign-in runs as the staff account', async () => {
    const { req, nexted } = await call(authenticate, 'GET', '/api/v1/auth/me');
    expect(nexted).toBe(true);
    expect(req.user).toMatchObject({ user_id: STAFF, role: 'staff' });
    expect(req.staff).toBeUndefined();
  });

  it('removed from the team: signed out with which store and what to do (the app shows it)', async () => {
    mockStaffFind.mockResolvedValue(null);
    mockRemovedMessage.mockResolvedValue('You were removed from QA Gadgets Ltd. Ask the owner if this is a mistake.');
    const { res, nexted } = await call(authenticate, 'GET', '/api/v1/seller/home');
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({
      success: false,
      code: 'NOT_ON_TEAM',
      error: 'You were removed from QA Gadgets Ltd. Ask the owner if this is a mistake.',
    });
    expect(mockRemovedMessage).toHaveBeenCalledWith(STAFF);
  });

  it('removed, store unknown: the general message, same code', async () => {
    mockStaffFind.mockResolvedValue(null);
    mockRemovedMessage.mockResolvedValue(null);
    const { res } = await call(authenticate, 'GET', '/api/v1/auth/me');
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('NOT_ON_TEAM');
    expect(res.body.error).toMatch(/no longer on a store team/);
  });

  it('removed, asking for an owner-only route: still told they were removed, not "owner only"', async () => {
    mockStaffFind.mockResolvedValue(null);
    mockRemovedMessage.mockResolvedValue('You were removed from QA Gadgets Ltd. Ask the owner if this is a mistake.');
    const { res } = await call(authenticate, 'GET', '/api/v1/seller/payouts');
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('NOT_ON_TEAM');
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('a closed store turns staff sign-in off', async () => {
    mockStaffFind.mockResolvedValue(team({ storeClosedAt: new Date() }));
    const { res } = await call(authenticate, 'GET', '/api/v1/seller/home');
    expect(res.statusCode).toBe(403);
  });

  it('a suspended store: staff can’t act for it', async () => {
    mockStaffFind.mockResolvedValue(team({ isActive: false }));
    const { res } = await call(authenticate, 'POST', '/api/v1/gadgets');
    expect(res.statusCode).toBe(403);
  });
});

describe('optionalAuth() for store staff', () => {
  it('opening a listing runs as the store (so a pending listing shows)', async () => {
    const { req, nexted } = await call(optionalAuth as typeof authenticate, 'GET', `/api/v1/gadgets/${ROW}`);
    expect(nexted).toBe(true);
    expect(req.user?.user_id).toBe(OWNER);
    expect(req.staff?.user_id).toBe(STAFF);
  });

  it('anything else is a visitor', async () => {
    const { req, nexted } = await call(optionalAuth as typeof authenticate, 'GET', `/api/v1/stores/${OWNER}`);
    expect(nexted).toBe(true);
    expect(req.user).toBeUndefined();
  });
});
