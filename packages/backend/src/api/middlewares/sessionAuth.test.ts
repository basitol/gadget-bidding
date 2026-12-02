/**
 * authenticate() reads who's asking from the database on every request (2026-12-02):
 *   - the role and "is on" come from the users row, never the token's claim (admin routes use it);
 *   - the token's session (`sid`) must still be signed in, for every role (signing out other
 *     sessions after an email / phone / 2-step change ends their access tokens at once);
 *   - the admin dashboard's session is an httpOnly cookie (team members only), and changes made
 *     with it need the X-CSRF-Token header.
 * Plus the dashboard's cookie sign-in, refresh and log out (auth.controller).
 */
import { EventEmitter } from 'events';
import type { NextFunction, Request, Response } from 'express';

const mockSessionRow = jest.fn();
const mockLogout = jest.fn();
const mockSessionIdOf = jest.fn();
const mockRefresh = jest.fn();

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: {
    $queryRaw: (...a: unknown[]) => Promise.resolve([mockSessionRow(...a)].filter(Boolean)),
    user: { update: () => Promise.resolve() },
    refreshToken: { update: () => Promise.resolve() },
    storeStaff: { findUnique: () => Promise.resolve(null) },
    auditLog: { findFirst: () => Promise.resolve(null) },
  },
}));
jest.mock('../../services/audit/audit.service', () => ({
  recordAuditEventSafe: () => undefined,
  recordAuditEvent: () => Promise.resolve(),
  recordFailedLogin: () => Promise.resolve(),
}));
jest.mock('../../services/auth/auth.service', () => ({
  ...jest.requireActual('../../services/auth/auth.service'),
  logoutUser: (...a: unknown[]) => mockLogout(...a),
  sessionIdOf: (...a: unknown[]) => mockSessionIdOf(...a),
  refreshAccessToken: (...a: unknown[]) => mockRefresh(...a),
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { adminOnly, authenticate, optionalAuth } from './auth.middleware';
import { generateAccessToken } from '../../utils/jwt';
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  cookieOriginAllowed,
  csrfMatches,
  csrfTokenFor,
  parseCookies,
} from './authCookies';
import * as authController from '../controllers/auth.controller';

const USER = 'aaaaaaaa-0000-4000-8000-000000000001';
const SID = 'dddddddd-0000-4000-8000-000000000004';

const row = (over: Record<string, unknown> = {}) => ({
  id: USER,
  is_active: true,
  deleted: false,
  role: 'bidder',
  email: 'a@x.test',
  phone_number: '+2348030000001',
  two_factor_enabled: true,
  active_stale: false,
  admin_role_id: null,
  admin_is_super: null,
  admin_permissions: null,
  session_id: SID,
  session_live: true,
  session_seen_stale: false,
  ...over,
});
const adminRow = (over: Record<string, unknown> = {}) =>
  row({ role: 'admin', admin_role_id: 'r1', admin_is_super: true, admin_permissions: {}, ...over });

/** sid null: a token from before sessions had ids. */
const tokenAs = (role: string, sid: string | null = SID) =>
  generateAccessToken({ user_id: USER, phone_number: '+2348030000001', role, ...(sid ? { sid } : {}) });

type Res = Response & { body?: any; statusCode: number; cookies: Record<string, { value: string; opts: any }>; cleared: string[] };

class FakeRes extends EventEmitter {
  statusCode = 200;
  body: any;
  cookies: Record<string, { value: string; opts: any }> = {};
  cleared: string[] = [];
  status(code: number) {
    this.statusCode = code;
    return this;
  }
  json(body: unknown) {
    this.body = body;
    this.emit('finish');
    return this;
  }
  cookie(name: string, value: string, opts: unknown) {
    this.cookies[name] = { value, opts };
    return this;
  }
  clearCookie(name: string) {
    this.cleared.push(name);
    return this;
  }
}

const makeReq = (method: string, url: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  ({
    method,
    originalUrl: url,
    url,
    headers,
    body,
    secure: false,
    ip: '203.0.113.9',
    socket: {},
    get: (name: string) => headers[name.toLowerCase()],
  }) as unknown as Request;

const run = async (mw: typeof authenticate, req: Request) => {
  const res = new FakeRes() as unknown as Res;
  let nexted = false;
  await new Promise<void>(resolve => {
    const origJson = res.json.bind(res);
    res.json = ((b: unknown) => {
      const out = origJson(b);
      resolve();
      return out;
    }) as Res['json'];
    const next: NextFunction = () => {
      nexted = true;
      resolve();
    };
    mw(req, res, next);
  });
  return { req, res, nexted };
};

const bearer = (method: string, url: string, token: string) => makeReq(method, url, { authorization: `Bearer ${token}` });
const cookieReq = (method: string, url: string, token: string, extra: Record<string, string> = {}) =>
  makeReq(method, url, { cookie: `other=1; ${ACCESS_COOKIE}=${encodeURIComponent(token)}`, ...extra });

beforeEach(() => {
  mockSessionRow.mockReturnValue(row());
  mockLogout.mockResolvedValue(undefined);
});

describe('the role comes from the database, not the token', () => {
  it('a token that says admin, for a buyer account: a buyer, and admin routes refuse it', async () => {
    const { req, nexted } = await run(authenticate, bearer('GET', '/api/v1/admin/overview', tokenAs('admin')));
    expect(nexted).toBe(true);
    expect(req.user).toMatchObject({ user_id: USER, role: 'bidder', sid: SID });
    expect(req.admin).toBeUndefined();
    const res = new FakeRes() as unknown as Res;
    const next = jest.fn();
    adminOnly(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('a token that says buyer, for an account made admin since: admin, with its role loaded', async () => {
    mockSessionRow.mockReturnValue(adminRow());
    const { req } = await run(authenticate, bearer('GET', '/api/v1/admin/overview', tokenAs('bidder')));
    expect(req.user?.role).toBe('admin');
    expect(req.admin).toMatchObject({ role_id: 'r1', is_super: true, two_factor: true });
  });

  it('a suspended account: 403 with the plain message', async () => {
    mockSessionRow.mockReturnValue(row({ is_active: false }));
    const { res, nexted } = await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs('bidder')));
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'ACCOUNT_PAUSED', error: 'This account is suspended. Please contact support.' });
  });

  it('a deleted account: 401 ACCOUNT_DELETED, so the app signs out and says so (not "suspended")', async () => {
    mockSessionRow.mockReturnValue(row({ is_active: false, deleted: true }));
    const { res, nexted } = await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs('bidder')));
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: 'ACCOUNT_DELETED', error: 'This account was deleted.' });
  });

  it('store staff whose store was deleted are told why', async () => {
    mockSessionRow.mockReturnValue(row({ role: 'staff', is_active: false, deleted: true }));
    const { res } = await run(authenticate, bearer('GET', '/api/v1/seller/home', tokenAs('staff')));
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({
      code: 'ACCOUNT_DELETED',
      error: 'This store’s account was deleted, so your staff account was deleted too.',
    });
  });

  it('one query per request (the account, its admin role and the session together)', async () => {
    await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs('bidder')));
    expect(mockSessionRow).toHaveBeenCalledTimes(1);
  });
});

describe('a signed-out session ends its access tokens at once, for every role', () => {
  it.each([['bidder'], ['seller'], ['admin']])('%s: revoked session → 401 SESSION_ENDED (the app refreshes, fails, signs out)', async role => {
    mockSessionRow.mockReturnValue(row({ role, session_live: false }));
    const { res, nexted } = await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs(role)));
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('SESSION_ENDED');
  });

  it('a session id that isn’t this account’s → 401', async () => {
    mockSessionRow.mockReturnValue(row({ session_id: null, session_live: null }));
    const { res } = await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs('bidder')));
    expect(res.statusCode).toBe(401);
  });

  it('a token from before sessions had ids still works until it expires', async () => {
    mockSessionRow.mockReturnValue(row({ session_id: null, session_live: null }));
    const { nexted } = await run(authenticate, bearer('GET', '/api/v1/me/summary', tokenAs('bidder', null)));
    expect(nexted).toBe(true);
  });

  it('optionalAuth: a signed-out session browses as a visitor', async () => {
    mockSessionRow.mockReturnValue(row({ session_live: false }));
    const { req, nexted } = await run(optionalAuth as typeof authenticate, bearer('GET', '/api/v1/gadgets', tokenAs('bidder')));
    expect(nexted).toBe(true);
    expect(req.user).toBeUndefined();
  });
});

describe('the admin dashboard’s cookie session', () => {
  beforeEach(() => mockSessionRow.mockReturnValue(adminRow()));

  it('reads with the cookie alone', async () => {
    const { req, nexted } = await run(authenticate, cookieReq('GET', '/api/v1/admin/overview', tokenAs('admin')));
    expect(nexted).toBe(true);
    expect(req.user?.role).toBe('admin');
  });

  it('a change without X-CSRF-Token is refused (403 CSRF_FAILED); with the right one it goes through', async () => {
    const token = tokenAs('admin');
    const refused = await run(authenticate, cookieReq('POST', '/api/v1/admin/team/x/suspend', token));
    expect(refused.nexted).toBe(false);
    expect(refused.res.statusCode).toBe(403);
    expect(refused.res.body).toEqual({ success: false, error: 'Reload the page and try again.', code: 'CSRF_FAILED' });

    const wrong = await run(authenticate, cookieReq('POST', '/api/v1/admin/team/x/suspend', token, { 'x-csrf-token': csrfTokenFor('another-session') }));
    expect(wrong.res.statusCode).toBe(403);

    const ok = await run(authenticate, cookieReq('POST', '/api/v1/admin/team/x/suspend', token, { 'x-csrf-token': csrfTokenFor(SID) }));
    expect(ok.nexted).toBe(true);
  });

  it('the apps’ Bearer header needs no CSRF token', async () => {
    const { nexted } = await run(authenticate, bearer('POST', '/api/v1/admin/team/x/suspend', tokenAs('admin')));
    expect(nexted).toBe(true);
  });

  it('a cookie for an account that isn’t on the team any more → 401', async () => {
    mockSessionRow.mockReturnValue(row({ role: 'bidder' }));
    const { res } = await run(authenticate, cookieReq('GET', '/api/v1/admin/overview', tokenAs('admin')));
    expect(res.statusCode).toBe(401);
  });
});

describe('cookie helpers', () => {
  it('parses a Cookie header (first one wins, URL-decoded)', () => {
    expect(parseCookies('a=1; b=x%20y; a=2')).toEqual({ a: '1', b: 'x y' });
    expect(parseCookies(undefined)).toEqual({});
  });

  it('the CSRF token is tied to the session', () => {
    expect(csrfMatches(SID, csrfTokenFor(SID))).toBe(true);
    expect(csrfMatches(SID, csrfTokenFor('other'))).toBe(false);
    expect(csrfMatches(SID, undefined)).toBe(false);
    expect(csrfMatches(undefined, csrfTokenFor(SID))).toBe(false);
  });

  it('only the dashboard (FRONTEND_URL) or localhost may use the cookie from a browser', () => {
    expect(cookieOriginAllowed('http://localhost:5173')).toBe(true);
    expect(cookieOriginAllowed('https://evil.example')).toBe(false);
    expect(cookieOriginAllowed(undefined)).toBe(false);
  });
});

describe('cookie sign-in, refresh and log out (auth.controller)', () => {
  const tokens = (role: string) => ({
    access_token: tokenAs(role),
    refresh_token: 'refresh-abc',
    user: { id: USER, role },
  });
  const cookieMode = { 'x-auth-mode': 'cookie' };

  it('sign-in with X-Auth-Mode: cookie: httpOnly, SameSite=Strict cookies; the body has the user and CSRF token, no tokens', async () => {
    const res = new FakeRes() as unknown as Res;
    await authController.sendSession(makeReq('POST', '/api/v1/auth/login', cookieMode), res, tokens('admin'), 'Login successful');
    expect(res.cookies[ACCESS_COOKIE]).toMatchObject({ opts: expect.objectContaining({ httpOnly: true, sameSite: 'strict', path: '/' }) });
    expect(res.cookies[REFRESH_COOKIE]).toMatchObject({
      value: 'refresh-abc',
      opts: expect.objectContaining({ httpOnly: true, sameSite: 'strict', path: '/api/v1/auth' }),
    });
    expect(res.body.data).toEqual({ user: { id: USER, role: 'admin' }, csrf_token: csrfTokenFor(SID) });
    expect(JSON.stringify(res.body)).not.toContain('refresh-abc');
  });

  it('a non-team account asking for cookies is signed out again and refused', async () => {
    const res = new FakeRes() as unknown as Res;
    await authController.sendSession(makeReq('POST', '/api/v1/auth/login', cookieMode), res, tokens('bidder'));
    expect(res.statusCode).toBe(403);
    expect(res.cookies).toEqual({});
    expect(mockLogout).toHaveBeenCalledWith('refresh-abc');
  });

  it('the apps (no header) still get their tokens in the body', async () => {
    const res = new FakeRes() as unknown as Res;
    await authController.sendSession(makeReq('POST', '/api/v1/auth/login'), res, tokens('bidder'));
    expect(res.body.data.access_token).toEqual(expect.any(String));
    expect(res.cookies).toEqual({});
  });

  it('a 2-step challenge goes out as it is', async () => {
    const res = new FakeRes() as unknown as Res;
    const challenge = { two_factor_required: true, method: 'totp', verification_id: 'v1' };
    await authController.sendSession(makeReq('POST', '/api/v1/auth/login', cookieMode), res, challenge);
    expect(res.body.data).toEqual(challenge);
  });

  it('refresh from the cookie needs the CSRF token, then sets a new access cookie', async () => {
    mockSessionIdOf.mockResolvedValue(SID);
    mockRefresh.mockResolvedValue({ access_token: tokenAs('admin'), refresh_token: 'refresh-abc', sid: SID, role: 'admin' });
    const cookie = { cookie: `${REFRESH_COOKIE}=refresh-abc` };

    const refused = new FakeRes() as unknown as Res;
    await authController.refreshToken(makeReq('POST', '/api/v1/auth/refresh-token', cookie), refused);
    expect(refused.statusCode).toBe(403);
    expect(mockRefresh).not.toHaveBeenCalled();

    const res = new FakeRes() as unknown as Res;
    await authController.refreshToken(makeReq('POST', '/api/v1/auth/refresh-token', { ...cookie, 'x-csrf-token': csrfTokenFor(SID) }), res);
    expect(res.statusCode).toBe(200);
    expect(res.cookies[ACCESS_COOKIE]).toBeDefined();
    expect(res.body.data).toEqual({ csrf_token: csrfTokenFor(SID) });
  });

  it('refresh with the app’s refresh_token in the body is unchanged (tokens in the body)', async () => {
    mockRefresh.mockResolvedValue({ access_token: 'new-access', refresh_token: 'refresh-abc', sid: SID, role: 'bidder' });
    const res = new FakeRes() as unknown as Res;
    await authController.refreshToken(makeReq('POST', '/api/v1/auth/refresh-token', {}, { refresh_token: 'refresh-abc' }), res);
    expect(res.body.data).toEqual({ access_token: 'new-access', refresh_token: 'refresh-abc' });
  });

  it('no cookie and no body: 401 (sign in again)', async () => {
    const res = new FakeRes() as unknown as Res;
    await authController.refreshToken(makeReq('POST', '/api/v1/auth/refresh-token'), res);
    expect(res.statusCode).toBe(401);
  });

  it('log out from the dashboard revokes the cookie’s session and clears both cookies', async () => {
    const res = new FakeRes() as unknown as Res;
    await authController.logout(makeReq('POST', '/api/v1/auth/logout', { cookie: `${REFRESH_COOKIE}=refresh-abc` }), res);
    expect(mockLogout).toHaveBeenCalledWith('refresh-abc');
    expect(res.cleared.sort()).toEqual([ACCESS_COOKIE, REFRESH_COOKIE].sort());
    expect(res.statusCode).toBe(200);
  });
});
