import { Request, Response, NextFunction } from 'express';
import { isSellerRole } from '@gadget-bidding/shared';
import { verifyAccessToken } from '../../utils/jwt';
import { sendError } from '../../utils/response';
import prisma from '../../config/prisma';
import { AdminAccess, checkAdminRequest, toAdminAccess } from '../../services/admin/permissions';
import { StaffActor, staffAccessFor, staffDenialFor } from '../../services/seller/staffPermissions';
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

/** Session "last seen" and the person's "last active" are written at most this often. */
const SEEN_EVERY_MS = 5 * 60_000;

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

const authenticateUser = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    // Get token from header
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return sendError(res, 'No authentication token provided', 401);
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Verify token
    const decoded = verifyAccessToken(token);

    const admin = decoded.role === 'admin';
    const user = await prisma.user.findUnique({
      where: { id: decoded.user_id },
      select: {
        id: true,
        isActive: true,
        role: true,
        email: true,
        lastActiveAt: true,
        // Team members: what their role allows, and the session this token belongs to.
        ...(admin
          ? {
              twoFactorEnabled: true,
              adminRole: { select: { id: true, isSuper: true, permissions: true } },
              ...(decoded.sid
                ? { refreshTokens: { where: { id: decoded.sid }, select: { isRevoked: true, expiresAt: true, lastUsedAt: true } } }
                : {}),
            }
          : {}),
      },
    });

    if (!user) {
      return sendError(res, 'This account is suspended. Please contact support.', 403);
    }
    if (user.isActive === false) {
      // A team member paused mid-session: the dashboard signs them out and shows why.
      const { pauseDetailsFor } = await import('../../services/auth/auth.service');
      return res.status(403).json({
        success: false,
        error: user.role === 'admin' ? 'Your admin access is paused.' : 'This account is suspended. Please contact support.',
        code: 'ACCOUNT_PAUSED',
        ...(user.role === 'admin' ? { data: await pauseDetailsFor(user) } : {}),
      });
    }

    // "Last active" for the team: written at most every 5 minutes, never waited on.
    if (!user.lastActiveAt || Date.now() - user.lastActiveAt.getTime() > SEEN_EVERY_MS) {
      prisma.user.update({ where: { id: user.id }, data: { lastActiveAt: new Date() } }).catch(() => {});
    }

    if (admin && user.role === 'admin') {
      // Signed out from Settings (this device, other devices, or everywhere): the access token stops at once.
      if (decoded.sid) {
        const session = (user as { refreshTokens?: { isRevoked: boolean | null; expiresAt: Date; lastUsedAt: Date | null }[] })
          .refreshTokens?.[0];
        if (!session || session.isRevoked || session.expiresAt < new Date()) {
          return res.status(401).json({ success: false, error: 'You were signed out. Sign in again.', code: 'SESSION_ENDED' });
        }
        if (!session.lastUsedAt || Date.now() - session.lastUsedAt.getTime() > SEEN_EVERY_MS) {
          prisma.refreshToken.update({ where: { id: decoded.sid }, data: { lastUsedAt: new Date() } }).catch(() => {});
        }
      }
      req.admin = toAdminAccess(user as unknown as Parameters<typeof toAdminAccess>[0]);
    }

    // Store staff run the store (as the owner's seller account) but never its money, security or team.
    if (decoded.role === 'staff') {
      if (await applyStaffAccess(req, res, decoded)) next();
      return;
    }

    // Attach user to request
    req.user = decoded;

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
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      const decoded = verifyAccessToken(token);
      if (decoded.role === 'staff') {
        // Staff see what their store sees (its pending listings); anything else, as a visitor.
        if (staffAccessFor(req.method, req.originalUrl) !== 'store') return next();
        void loadStaffTeam(decoded.user_id)
          .then(team => {
            if (team && !team.seller.storeClosedAt && team.seller.isActive !== false) actAsStore(req, decoded, team);
          })
          .catch(() => {})
          .finally(() => next());
        return;
      }
      req.user = decoded;
    }

    next();
  } catch (error) {
    // Continue without user authentication
    next();
  }
};
