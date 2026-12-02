import { AdminArea, AccessLevel, AdminPermissions, MONEY_AREAS, accessFor, cleanPermissions } from '@gadget-bidding/shared';

/**
 * Which area of Settings › Roles & permissions each admin route belongs to.
 *
 * Reading (GET/HEAD) needs "view" on the area; anything else needs "manage". Routes every
 * team member uses (overview, counts, search, their own account) are open to all. A route that
 * isn't listed here needs Super admin, so a new route is closed until someone maps it.
 */

/**
 * Any one of the listed areas is enough (orders are read by both the hub and money pages).
 * 'super': Super admin only, on purpose (listed so it's clear it wasn't forgotten).
 */
type Rule = { test: RegExp; area: AdminArea | AdminArea[] | 'open' | 'super' };

/** Paths after /api/v1/admin, and the few admin routes outside it (/gadgets/:id/approve). */
const RULES: Rule[] = [
  // Everyone on the team.
  { test: /^\/(overview|stats|queues|tasks|launch-checklist|activity|search|client-errors)(\/|$)/, area: 'open' },
  { test: /^\/me(\/|$)/, area: 'open' },
  // Your own role comes with /me; the team, invites and every role are Team & roles.
  { test: /^\/(team|roles)(\/|$)/, area: 'team' },
  { test: /^\/approvals(\/|$)/, area: 'users' },

  // Verification
  { test: /^\/seller-applications(\/|$)/, area: 'seller_kyb' },
  { test: /^\/sellers\/kyb-pending$/, area: 'seller_kyb' },
  { test: /^\/sellers\/[^/]+\/kyb(\/|$)/, area: 'seller_kyb' },
  { test: /^\/(gadgets|listing-additions|listing-reports|listing-review)(\/|$)/, area: 'listings' },

  // Inspection hub
  { test: /^\/hub(\/|$)/, area: 'inspections' },
  { test: /^\/inspection-checks$/, area: 'inspections' },
  { test: /^\/orders\/[^/]+\/(inspection|second-place-offer)$/, area: 'inspections' },

  // Disputes (and the support chats the same people answer). The item being back is what sends the refund.
  { test: /^\/disputes\/[^/]+\/return-received$/, area: 'refunds' },
  { test: /^\/(disputes|support)(\/|$)/, area: 'disputes' },

  // Orders: the hub reads them and moves them along; changing payment or payout status is money.
  { test: /^\/orders(\/|$)/, area: ['inspections', 'payouts'] },

  // Money
  { test: /^\/(seller-payouts|payments)(\/|$)/, area: 'payouts' },
  // Payouts & escrow pages: refunds are Refunds, the rest (payouts, runs, ledger, reconciliation, settings) Escrow & payouts.
  { test: /^\/money\/refunds(\/|$)/, area: 'refunds' },
  { test: /^\/money(\/|$)/, area: 'payouts' },

  // Marketplace
  { test: /^\/(auctions|live-auctions)(\/|$)/, area: 'auctions' },
  // A seller's 2-step off (lost phone and backup codes): opens their account and pauses payouts.
  { test: /^\/people\/sellers\/[^/]+\/reset-two-step$/, area: 'super' },
  // Deleting an account someone asked us to delete (by email): can't be undone.
  { test: /^\/people\/[^/]+\/delete-account$/, area: 'super' },
  { test: /^\/(users|people|restrictions|data-requests)(\/|$)/, area: 'users' },
  { test: /^\/sellers\/[^/]+\/(store|reopen-store)$/, area: 'users' },

  // Settings
  { test: /^\/(rules|app-config|device-models)(\/|$)/, area: 'rules' },
  { test: /^\/audit-logs(\/|$)/, area: 'audit' },
];

const ADMIN_PREFIX = /^\/api\/v\d+\/admin(?=\/|$)/;
const GADGET_REVIEW = /^\/api\/v\d+\/gadgets\/[^/]+\/(approve|reject)$/;
const ORDER_UPDATE = /^\/orders\/[^/]+$/;
/** Order fields only money can change. */
const MONEY_ORDER_FIELDS = ['payout_status', 'payout_reference', 'payment_status'];

/** The areas a request needs (any one), 'open' for everyone on the team, or null (Super admin only). */
export const areasForRequest = (method: string, originalUrl: string, body?: unknown): AdminArea[] | 'open' | null => {
  const path = originalUrl.split('?')[0].replace(/\/+$/, '');
  if (GADGET_REVIEW.test(path)) return ['listings'];
  if (!ADMIN_PREFIX.test(path)) return null;
  const rest = path.replace(ADMIN_PREFIX, '') || '/';
  if (rest === '/') return 'open';
  if (method === 'PATCH' && ORDER_UPDATE.test(rest) && body && typeof body === 'object') {
    if (MONEY_ORDER_FIELDS.some(f => f in (body as Record<string, unknown>))) return ['payouts'];
  }
  const area = RULES.find(r => r.test.test(rest))?.area;
  if (!area || area === 'super') return null;
  if (area === 'open') return 'open';
  return Array.isArray(area) ? area : [area];
};

export const levelNeeded = (method: string): Exclude<AccessLevel, 'none'> =>
  method === 'GET' || method === 'HEAD' ? 'view' : 'manage';

/** What authenticate() loads for a team member. */
export type AdminAccess = {
  role_id: string | null;
  is_super: boolean;
  permissions: AdminPermissions;
  two_factor: boolean;
};

export const toAdminAccess = (user: {
  twoFactorEnabled: boolean;
  adminRole: { id: string; isSuper: boolean; permissions: unknown } | null;
}): AdminAccess => ({
  role_id: user.adminRole?.id ?? null,
  is_super: !!user.adminRole?.isSuper,
  permissions: cleanPermissions(user.adminRole?.permissions),
  two_factor: user.twoFactorEnabled,
});

export const levelFor = (access: AdminAccess | undefined, area: AdminArea): AccessLevel =>
  access ? accessFor({ is_super: access.is_super, permissions: access.permissions }, area) : 'none';

export const can = (access: AdminAccess | undefined, area: AdminArea, need: 'view' | 'manage') => {
  const level = levelFor(access, area);
  return need === 'view' ? level !== 'none' : level === 'manage';
};

export type Denial = { status: 403; code: 'PERMISSION_DENIED' | 'TWO_STEP_REQUIRED'; error: string };

const SUPER_ONLY: Denial = { status: 403, code: 'PERMISSION_DENIED', error: 'Only a Super admin can do this.' };

/** Why this request isn't allowed, or null when it is. */
export const checkAdminRequest = (
  access: AdminAccess | undefined,
  req: { method: string; originalUrl: string; body?: unknown }
): Denial | null => {
  const areas = areasForRequest(req.method, req.originalUrl, req.body);
  if (areas === 'open') return null;
  if (areas === null) return access?.is_super ? null : SUPER_ONLY;
  const need = levelNeeded(req.method);
  const granted = areas.filter(a => can(access, a, need));
  if (!granted.length) {
    const canView = need === 'manage' && areas.some(a => can(access, a, 'view'));
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      error: canView
        ? 'Your role can see this but not change it. Ask a Super admin if you need to.'
        : 'Your role doesn’t include this. Ask a Super admin if you need it.',
    };
  }
  // Money pages stay closed until 2-step sign-in is on.
  if (!access?.two_factor && granted.every(a => MONEY_AREAS.includes(a))) {
    return {
      status: 403,
      code: 'TWO_STEP_REQUIRED',
      error: 'Turn on 2-step sign-in in Settings › My account to open money pages.',
    };
  }
  return null;
};
