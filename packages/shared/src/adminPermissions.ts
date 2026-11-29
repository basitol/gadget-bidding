/**
 * Team roles in the admin dashboard (Settings › Roles & permissions).
 *
 * Every team member has one role. A role gives each area one level:
 *   none   — the area's pages and actions are closed
 *   view   — pages open, nothing can be changed
 *   manage — pages open and every action works
 * The Super admin role has every area on manage and can't be edited.
 *
 * The backend maps each admin route to one of these areas (services/admin/permissions.ts);
 * the dashboard hides pages a role can't open. Money areas also need 2-step sign-in on.
 */

export type AdminArea =
  | 'seller_kyb'
  | 'listings'
  | 'inspections'
  | 'disputes'
  | 'payouts'
  | 'refunds'
  | 'auctions'
  | 'users'
  | 'rules'
  | 'team'
  | 'audit';

export type AccessLevel = 'none' | 'view' | 'manage';

export type AdminPermissions = Partial<Record<AdminArea, AccessLevel>>;

export type AdminAreaGroup = 'Verification' | 'Inspection hub' | 'Disputes' | 'Money' | 'Marketplace' | 'Settings';

export const ADMIN_AREAS: readonly {
  key: AdminArea;
  group: AdminAreaGroup;
  label: string;
  /** What manage lets someone do, in plain words. */
  description: string;
}[] = [
  { key: 'seller_kyb', group: 'Verification', label: 'Seller applications (KYB)', description: 'See documents and approve or reject businesses' },
  { key: 'listings', group: 'Verification', label: 'Listings', description: 'Check new listings before they go live' },
  { key: 'inspections', group: 'Inspection hub', label: 'Inspections', description: 'Record checklist results and pass or fail orders' },
  { key: 'disputes', group: 'Disputes', label: 'Disputes', description: 'See cases and decide to refund or release' },
  { key: 'payouts', group: 'Money', label: 'Escrow & payouts', description: 'See money held and release seller payouts' },
  { key: 'refunds', group: 'Money', label: 'Refunds', description: 'Send money back to buyers' },
  { key: 'auctions', group: 'Marketplace', label: 'Live auctions', description: 'Pause or cancel running auctions' },
  { key: 'users', group: 'Marketplace', label: 'Users', description: 'Suspend or restore buyers and sellers' },
  { key: 'rules', group: 'Settings', label: 'Fees & rules', description: 'Platform fee, bid steps, anti-snipe, pay window' },
  { key: 'team', group: 'Settings', label: 'Team & roles', description: 'Invite people and change roles' },
  { key: 'audit', group: 'Settings', label: 'Audit logs', description: 'See every admin action' },
];

export const ADMIN_AREA_KEYS = ADMIN_AREAS.map(a => a.key) as readonly AdminArea[];

/** Areas that move money: they stay closed until the person has 2-step sign-in on. */
export const MONEY_AREAS: readonly AdminArea[] = ['payouts', 'refunds'];

export const ACCESS_LEVELS: readonly AccessLevel[] = ['none', 'view', 'manage'];

export const ROLE_TINTS = ['blue', 'violet', 'amber', 'red', 'teal', 'green'] as const;
export type RoleTint = (typeof ROLE_TINTS)[number];

/** The role everyone else is measured against: every area on manage, can't be edited or deleted. */
export const SUPER_ADMIN_ROLE_KEY = 'super_admin';

/** One area's level for a role. Super admins have everything. */
export const accessFor = (
  role: { is_super?: boolean; permissions?: AdminPermissions | null } | null | undefined,
  area: AdminArea
): AccessLevel => {
  if (!role) return 'none';
  if (role.is_super) return 'manage';
  const level = role.permissions?.[area];
  return level === 'view' || level === 'manage' ? level : 'none';
};

/** Keep only known areas and levels; "none" is left out. */
export const cleanPermissions = (raw: unknown): AdminPermissions => {
  const out: AdminPermissions = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const area of ADMIN_AREA_KEYS) {
    const level = (raw as Record<string, unknown>)[area];
    if (level === 'view' || level === 'manage') out[area] = level;
  }
  return out;
};

/** "2 manage · 4 view only" */
export const permissionCounts = (role: { is_super?: boolean; permissions?: AdminPermissions | null }) => {
  let manage = 0;
  let view = 0;
  for (const area of ADMIN_AREA_KEYS) {
    const level = accessFor(role, area);
    if (level === 'manage') manage += 1;
    else if (level === 'view') view += 1;
  }
  return { manage, view };
};

/** Team passwords: at least 12 characters with a number. Returns what's missing, or null. */
export const TEAM_PASSWORD_MIN = 12;
export const teamPasswordProblem = (password: string): string | null => {
  if (password.length < TEAM_PASSWORD_MIN) return `Use at least ${TEAM_PASSWORD_MIN} characters.`;
  if (!/\d/.test(password)) return 'Add at least one number.';
  return null;
};

/** Invite links work for this long. */
export const TEAM_INVITE_HOURS = 72;

/** Backup codes made at a time. */
export const BACKUP_CODE_COUNT = 8;
