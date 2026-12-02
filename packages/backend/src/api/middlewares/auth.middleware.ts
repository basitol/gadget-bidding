import { Request, Response, NextFunction } from 'express';
import { isSellerRole, normalizeUserRole } from '@gadget-bidding/shared';
import { verifyAccessToken } from '../../utils/jwt';
import { sendError } from '../../utils/response';
import prisma from '../../config/prisma';
import { AdminAccess, checkAdminRequest, toAdminAccess } from '../../services/admin/permissions';
import { StaffActor, staffAccessFor, staffDenialFor } from '../../services/seller/staffPermissions';
import { SessionUser, isUuid, loadSessionUser, touchSession } from '../../services/auth/sessionUser';
import { ACCESS_COOKIE, CSRF_FAILED, CSRF_HEADER, csrfMatches, isMutation, readCookie } from './authCookies';
import type { JwtPayload } from '../../utils/jwt';

// Extend Express Request to include user data
declare global {
  namespace Express {
    interface Request {
      user?: {
        user_id: string;
        phone_number: string;
        role: string;
        /** The session (refresh_tokens row) this access token came from. Tokens from before sessions had none. */
        sid?: string;
      };
      /** Team members: their role's areas and whether 2-step is on (Settings › Roles & permissions). */
      admin?: AdminAccess;
      /**
       * Store staff acting for their store: req.user is then the store owner's seller account and
       * this is who actually made the request (services/seller/staffPermissions.ts).
       */
      staff?: StaffActor;
    }
  }
}

const NOT_ON_TEAM = "You're no longer on a store team. Ask the store owner to add you again.";

type StaffTeam = {
  id: string;
  fullName: string;
  sellerId: string;
  seller: { storeClosedAt: Date | null; isActive: boolean | null; role: string; phoneNumber: string };
};

const loadStaffTeam = (userId: string): Promise<StaffTeam | null> =>
  prisma.storeStaff.findUnique({
    where: { userId },
    select: {
      id: true,
      fullName: true,
      sellerId: true,
      seller: { select: { storeClosedAt: true, isActive: true, role: true, phoneNumber: true } },
    },
  });

/** Run the rest of this request as the store, remembering which staff member it was. */
const actAsStore = (req: Request, decoded: JwtPayload, team: StaffTeam) => {
  req.staff = { user_id: decoded.user_id, staff_id: team.id, full_name: team.fullName, store_id: team.sellerId };
  req.user = { user_id: team.sellerId, phone_number: team.seller.phoneNumber, role: team.seller.role, sid: decoded.sid };
};

/**
 * Every change a staff member makes for the store goes in the audit log under their own account,
 * once the response is sent (so it says whether it worked).
 */
const auditStaffRequest = (req: Request, res: Response, refused?: { code: string; team: StaffTeam }) => {
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (!mutation && !refused) return;
  const path = req.originalUrl.split('?')[0];
  // A refused request never runs as the store (no req.staff), but it's still filed under it.
  const who = req.staff
    ? { store_id: req.staff.store_id, staff_id: req.staff.staff_id, staff_name: req.staff.full_name }
    : refused
      ? { store_id: refused.team.sellerId, staff_id: refused.team.id, staff_name: refused.team.fullName }
      : null;
  const write = (status: number) =>
    void import('../../services/audit/audit.service').then(audit =>
      audit.recordAuditEventSafe({
        req,
        userId: req.staff?.user_id ?? req.user?.user_id,
        action: refused ? 'store_staff_refused' : 'store_staff_action',
        resourceType: 'store',
        resourceId: who?.store_id ?? null,
        changes: {
          method: req.method,
          path,
          status,
          ...(who ? { staff_id: who.staff_id, staff_name: who.staff_name } : {}),
          ...(refused ? { code: refused.code } : {}),
        },
      })
    );
  if (refused) return write(403);
  res.once('finish', () => write(res.statusCode));
};

/**
 * A store staff session: refuse owner-only and non-store requests, then run the request either as
 * the store (listings, orders, hub, store details, cases) or as the staff account itself.
 * Returns false when it has already answered.
 */
const applyStaffAccess = async (req: Request, res: Response, decoded: JwtPayload): Promise<boolean> => {
  const access = staffAccessFor(req.method, req.originalUrl);
  const team = await loadStaffTeam(decoded.user_id);
  if (!team) {
    // Removed from the team: their sessions are gone too. The app signs out on this code and shows
    // the message ("You were removed from TechSwap Lagos. Ask the owner if this is a mistake.").
    const { removedFromStoreMessage } = await import('../../services/seller/staffActivity.service');
    const error = (await removedFromStoreMessage(decoded.user_id).catch(() => null)) ?? NOT_ON_TEAM;
    res.status(401).json({ success: false, error, code: 'NOT_ON_TEAM' });
    return false;
  }
  const denial = staffDenialFor(access);
  if (denial) {
    req.user = decoded;
    auditStaffRequest(req, res, { code: denial.code, team });
    res.status(denial.status).json({ success: false, error: denial.error, code: denial.code });
    return false;
  }
  if (team.seller.storeClosedAt) {
    sendError(res, 'This store is closed, so staff sign-in is off.', 403);
    return false;
  }
  if (access === 'self') {
    req.user = decoded;
    return true;
  }
  if (team.seller.isActive === false) {
    sendError(res, 'This store is suspended. The store owner can contact support.', 403);
    return false;
  }
  // authenticate() can run twice on one request (router-level and route-level): log it once.
  const first = !req.staff;
  actAsStore(req, decoded, team);
  if (first) auditStaffRequest(req, res);
  return true;
};

/**
 * Authenticate user via JWT
 */
export const authenticate = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  void authenticateUser(req, res, next);
};

/** The access token: the app's Bearer header, or the dashboard's httpOnly cookie. */
const tokenOf = (req: Request): { token?: string; viaCookie: boolean } => {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return { token: header.substring(7), viaCookie: false };
  const cookie = readCookie(req, ACCESS_COOKIE);
  return cookie ? { token: cookie, viaCookie: true } : { viaCookie: false };
};

type Resolved =
  | { ok: true; current: JwtPayload; user: SessionUser }
  | { ok: false; status: number; body: Record<string, unknown> };

const SIGNED_OUT = { success: false, error: 'You were signed out. Sign in again.', code: 'SESSION_ENDED' };

/**
 * Who's asking, from the token and the database: the role and "is on" from the users row (never the
 * token's claim), and the token's session (`sid`) still signed in. Cookie sessions are team members
 * only, and their changes need the CSRF header.
 */
const resolveRequest = async (req: Request, token: string, viaCookie: boolean): Promise<Resolved> => {
  const decoded = verifyAccessToken(token);
  if (viaCookie) {
    if (!decoded.sid) return { ok: false, status: 401, body: SIGNED_OUT };
    if (isMutation(req.method) && !csrfMatches(decoded.sid, req.get(CSRF_HEADER))) {
      return { ok: false, status: 403, body: { success: false, error: CSRF_FAILED, code: 'CSRF_FAILED' } };
    }
  }
  if (decoded.sid !== undefined && !isUuid(decoded.sid)) return { ok: false, status: 401, body: SIGNED_OUT };

  const user = await loadSessionUser(decoded.user_id, decoded.sid);
  if (!user) {
    return { ok: false, status: 403, body: { success: false, error: 'This account is suspended. Please contact support.' } };
  }
  const role = normalizeUserRole(user.role);
  // A deleted account (its own choice, our team, or its store's owner): signed out, not "suspended".
  if (user.deleted) {
    const error =
      role === 'staff'
        ? 'This store’s account was deleted, so your staff account was deleted too.'
        : 'This account was deleted.';
    return { ok: false, status: 401, body: { success: false, error, code: 'ACCOUNT_DELETED' } };
  }
  if (user.isActive === false) {
    // A team member paused mid-session: the dashboard signs them out and shows why.
    const { pauseDetailsFor } = await import('../../services/auth/auth.service');
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        error: role === 'admin' ? 'Your admin access is paused.' : 'This account is suspended. Please contact support.',
        code: 'ACCOUNT_PAUSED',
        ...(role === 'admin' ? { data: await pauseDetailsFor(user) } : {}),
      },
    };
  }
  // The dashboard's cookie session is for the team only.
  if (viaCookie && role !== 'admin') return { ok: false, status: 401, body: SIGNED_OUT };
  // Signed out (this device, other devices, everywhere, or after an email / phone / 2-step change):
  // the access token stops at once. Tokens from before sessions had ids carry none.
  if (decoded.sid && !user.session?.live) return { ok: false, status: 401, body: SIGNED_OUT };

  touchSession(user, decoded.sid);
  return { ok: true, current: { ...decoded, phone_number: user.phoneNumber, role }, user };
};

const authenticateUser = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { token, viaCookie } = tokenOf(req);
    if (!token) {
      return sendError(res, 'No authentication token provided', 401);
    }

    const resolved = await resolveRequest(req, token, viaCookie);
    if (!resolved.ok) return res.status(resolved.status).json(resolved.body);
    const { current, user } = resolved;

    if (current.role === 'admin') {
      req.admin = toAdminAccess(user);
    }

    // Store staff run the store (as the owner's seller account) but never its money, security or team.
    if (current.role === 'staff') {
      if (await applyStaffAccess(req, res, current)) next();
      return;
    }

    req.user = current;

    next();
  } catch (error: any) {
    return sendError(res, error.message || 'Invalid authentication token', 401);
  }
};

/**
 * Check if user has specific role(s)
 */
export const authorize = (...allowedRoles: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return sendError(res, 'Authentication required', 401);
    }

    if (!allowedRoles.includes(req.user.role)) {
      return sendError(
        res,
        'You do not have permission to access this resource',
        403
      );
    }

    next();
  };
};

/**
 * Check if user is a seller (can list gadgets)
 */
export const sellerOnly = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return sendError(res, 'Authentication required', 401);
  }

  if (!isSellerRole(req.user.role)) {
    return sendError(
      res,
      'Only sellers can perform this action. Please upgrade to a seller account.',
      403
    );
  }

  next();
};

/**
 * Require a seller's KYB (business identity) to be admin-approved before
 * they can list a gadget. Submitting KYB details only sets it to "pending"
 * — an admin has to approve it (see admin.controller.ts) before this passes.
 */
export const requireSellerKyb = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  void requireSellerKybCheck(req, res, next);
};

const requireSellerKybCheck = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!req.user) {
    return sendError(res, 'Authentication required', 401);
  }

  // Every rule for sending a new listing lives in one place.
  const { whyCantList } = await import('../../services/seller/listingGate.service');
  const block = await whyCantList(req.user.user_id);
  if (block) {
    return res.status(403).json({ success: false, error: block.message, code: block.code });
  }

  next();
};

/**
 * Team members only, and only what their role allows (Settings › Roles & permissions):
 * reading needs "view" on the route's area, changing needs "manage", money areas need 2-step on.
 * Every change a team member makes is written to the audit log (and every refusal).
 */
export const adminOnly = (req: Request, res: Response, next: NextFunction) => {
  if (!req.user) {
    return sendError(res, 'Authentication required', 401);
  }

  if (req.user.role !== 'admin' || !req.admin) {
    return sendError(res, 'Admin access required', 403);
  }

  const denial = checkAdminRequest(req.admin, req);
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (denial || mutation) {
    void import('../../services/audit/audit.service').then(audit =>
      audit.recordAuditEventSafe({
        req,
        action: denial ? 'admin_permission_denied' : 'admin_mutation_attempt',
        resourceType: 'admin',
        changes: { method: req.method, path: req.originalUrl.split('?')[0], ...(denial ? { code: denial.code } : {}) },
      })
    );
  }
  if (denial) {
    return res.status(denial.status).json({ success: false, error: denial.error, code: denial.code });
  }

  next();
};

/**
 * Optional authentication (attach user if token exists, but don't fail if not)
 */
export const optionalAuth = (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  void optionalUser(req)
    .catch(() => {
      // Continue as a visitor.
    })
    .finally(() => next());
};

/** Same checks as authenticate(); anything that fails leaves the request as a visitor's. */
const optionalUser = async (req: Request) => {
  const { token, viaCookie } = tokenOf(req);
  if (!token) return;
  const resolved = await resolveRequest(req, token, viaCookie);
  if (!resolved.ok) return;
  const { current, user } = resolved;
  if (current.role === 'staff') {
    // Staff see what their store sees (its pending listings); anything else, as a visitor.
    if (staffAccessFor(req.method, req.originalUrl) !== 'store') return;
    const team = await loadStaffTeam(current.user_id);
    if (team && !team.seller.storeClosedAt && team.seller.isActive !== false) actAsStore(req, current, team);
    return;
  }
  if (current.role === 'admin') req.admin = toAdminAccess(user);
  req.user = current;
};
