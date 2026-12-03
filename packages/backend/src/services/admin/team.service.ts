import crypto from 'crypto';
import { Request } from 'express';
import {
  ADMIN_AREAS,
  AdminArea,
  AdminPermissions,
  ROLE_TINTS,
  TEAM_INVITE_HOURS,
  accessFor,
  cleanPermissions,
  permissionCounts,
  teamPasswordProblem,
} from '@gadget-bidding/shared';
import prisma from '../../config/prisma';
import config from '../../config';
import logger from '../../utils/logger';
import { comparePassword, hashPassword } from '../../utils/password';
import { recordAuditEvent } from '../audit/audit.service';
import {
  buildTeamInviteEmail,
  sendBuiltEmail,
  sendTeamRoleChangedEmail,
  sendTeamSuspendedEmail,
  sendTeamTwoStepResetEmail,
} from '../notification/email.service';
import { issueTokensForUser, pauseDetailsFor, toPublicUser } from '../auth/auth.service';
import { backupCodesLeft, clearBackupCodes, makeBackupCodes } from '../auth/backupCodes';
import { forgetTrustedDevices } from '../auth/trustedDevices';
import { ReauthError, checkPassword, requireReauth } from '../auth/reauth.service';
import { acceptablePhone } from '../auth/phone';
import { ClientInfo, describeDevice, toSessionView } from '../auth/sessions';
import { areasForRequest } from './permissions';
import { Page, Paged } from './paging';

/**
 * Settings › Team, Invite, Roles & permissions, My account.
 *
 * Team members are users with role "admin" and one admin role. Rules that keep the team safe:
 * nobody changes their own role or suspends/removes themselves here; only a Super admin can give,
 * change or take away Super admin; the last active Super admin always stays.
 */

export class TeamError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code?: string
  ) {
    super(message);
  }
}

type Actor = { id: string; isSuper: boolean };
export const actorOf = (req: Request): Actor => ({ id: req.user!.user_id, isSuper: !!req.admin?.is_super });

const audit = (req: Request, action: string, resourceType: string, resourceId: string | null, changes?: object) =>
  recordAuditEvent({ req, action, resourceType, resourceId, changes: changes as never }).catch(err =>
    logger.error(`Failed to record ${action}:`, err)
  );

/**
 * "Confirm it's you" (ROADMAP #22): the body's reauth_token from POST /auth/reauth (password, plus the
 * 2-step code when it's on). A page from before this check sends none: it's told to reload.
 */
const assertConfirmed = async (req: Request) => {
  try {
    await requireReauth(
      req.user!.user_id,
      { token: (req.body ?? {}).reauth_token, sid: req.user?.sid },
      'Reload the page to change this.'
    );
  } catch (error) {
    if (error instanceof ReauthError) throw new TeamError(error.message, 400, error.code);
    throw error;
  }
};

/* ---------------- Roles ---------------- */

type RoleRow = {
  id: string;
  key: string;
  name: string;
  description: string;
  tint: string;
  permissions: unknown;
  isSuper: boolean;
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
};

const ROLE_SELECT = {
  id: true,
  key: true,
  name: true,
  description: true,
  tint: true,
  permissions: true,
  isSuper: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const roleView = (r: RoleRow, members?: number) => {
  const permissions = cleanPermissions(r.permissions);
  const counts = permissionCounts({ is_super: r.isSuper, permissions });
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    tint: r.tint,
    is_super: r.isSuper,
    is_system: r.isSystem,
    permissions: r.isSuper ? Object.fromEntries(ADMIN_AREAS.map(a => [a.key, 'manage'])) : permissions,
    manage_count: counts.manage,
    view_count: counts.view,
    ...(members !== undefined ? { members } : {}),
    updated_at: r.updatedAt.toISOString(),
  };
};
export type RoleView = ReturnType<typeof roleView>;

/** Members on the team now (not removed), suspended included. */
const ON_TEAM = { role: 'admin', teamRemovedAt: null, deletedAt: null } as const;

const SYSTEM_ORDER = ['super_admin', 'verification', 'hub_staff', 'finance', 'support'];

export const listRoles = async () => {
  const [roles, counts] = await Promise.all([
    prisma.adminRole.findMany({ select: ROLE_SELECT, orderBy: { createdAt: 'asc' } }),
    prisma.user.groupBy({ by: ['adminRoleId'], where: ON_TEAM, _count: { _all: true } }),
  ]);
  const byRole = new Map(counts.map(c => [c.adminRoleId, c._count._all]));
  const rank = (r: RoleRow) => {
    const i = SYSTEM_ORDER.indexOf(r.key);
    return i === -1 ? SYSTEM_ORDER.length : i;
  };
  return roles
    .sort((a, b) => rank(a) - rank(b) || a.createdAt.getTime() - b.createdAt.getTime())
    .map(r => roleView(r, byRole.get(r.id) ?? 0));
};

const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');

const roleKeyFor = (name: string) =>
  `custom_${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24)}_${crypto.randomBytes(3).toString('hex')}`;

export const createRole = async (
  req: Request,
  body: { name?: unknown; description?: unknown; tint?: unknown; permissions?: unknown }
) => {
  const name = cleanText(body.name, 40);
  const description = cleanText(body.description, 160);
  if (name.length < 2) throw new TeamError('Give the role a name.');
  if (description.length < 5) throw new TeamError('Say in a few words what this role does.');
  const tint = ROLE_TINTS.includes(body.tint as never) ? (body.tint as string) : 'blue';
  const permissions = cleanPermissions(body.permissions);
  const taken = await prisma.adminRole.findFirst({ where: { name: { equals: name, mode: 'insensitive' } }, select: { id: true } });
  if (taken) throw new TeamError(`There's already a role called ${name}.`);
  const role = await prisma.adminRole.create({
    data: { key: roleKeyFor(name), name, description, tint, permissions, createdBy: req.user!.user_id },
    select: ROLE_SELECT,
  });
  await audit(req, 'role_created', 'admin_role', role.id, { name, permissions });
  return roleView(role, 0);
};

/** Save a role's name, description or permissions. Applies to everyone with the role at their next click. */
export const updateRole = async (
  req: Request,
  id: string,
  body: { name?: unknown; description?: unknown; tint?: unknown; permissions?: unknown }
) => {
  const role = await prisma.adminRole.findUnique({ where: { id }, select: ROLE_SELECT });
  if (!role) throw new TeamError('That role no longer exists.', 404);
  if (role.isSuper) throw new TeamError('Super admin always has full access, so it can’t be changed.');

  const data: { name?: string; description?: string; tint?: string; permissions?: AdminPermissions; updatedAt: Date } = {
    updatedAt: new Date(),
  };
  if (body.name !== undefined) {
    const name = cleanText(body.name, 40);
    if (name.length < 2) throw new TeamError('Give the role a name.');
    const taken = await prisma.adminRole.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, id: { not: id } },
      select: { id: true },
    });
    if (taken) throw new TeamError(`There's already a role called ${name}.`);
    data.name = name;
  }
  if (body.description !== undefined) {
    const description = cleanText(body.description, 160);
    if (description.length < 5) throw new TeamError('Say in a few words what this role does.');
    data.description = description;
  }
  if (body.tint !== undefined && ROLE_TINTS.includes(body.tint as never)) data.tint = body.tint as string;
  if (body.permissions !== undefined) data.permissions = cleanPermissions(body.permissions);

  // Taking Team & roles away from your own role would lock you out of this page.
  const mine = req.admin?.role_id === id;
  if (mine && data.permissions && accessFor({ permissions: data.permissions }, 'team') !== 'manage') {
    throw new TeamError('You’d lose access to Team & roles. Ask another Super admin to change your role instead.');
  }

  const before = cleanPermissions(role.permissions);
  const updated = await prisma.adminRole.update({ where: { id }, data, select: ROLE_SELECT });
  const after = cleanPermissions(updated.permissions);
  const changed = ADMIN_AREAS.filter(a => (before[a.key] ?? 'none') !== (after[a.key] ?? 'none')).map(a => ({
    area: a.key,
    from: before[a.key] ?? 'none',
    to: after[a.key] ?? 'none',
  }));
  await audit(req, 'role_updated', 'admin_role', id, {
    role: updated.name,
    ...(data.name && data.name !== role.name ? { renamed_from: role.name } : {}),
    ...(changed.length ? { permissions: changed } : {}),
  });
  const members = await prisma.user.count({ where: { ...ON_TEAM, adminRoleId: id } });
  return roleView(updated, members);
};

export const deleteRole = async (req: Request, id: string) => {
  const role = await prisma.adminRole.findUnique({ where: { id }, select: ROLE_SELECT });
  if (!role) throw new TeamError('That role no longer exists.', 404);
  if (role.isSystem) throw new TeamError('Built-in roles can’t be deleted.');
  const members = await prisma.user.count({ where: { role: 'admin', adminRoleId: id } });
  if (members) throw new TeamError('Move everyone off this role first, then delete it.');
  await prisma.$transaction([
    prisma.adminInvite.updateMany({ where: { roleId: id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } }),
    prisma.adminRole.delete({ where: { id } }),
  ]);
  await audit(req, 'role_deleted', 'admin_role', id, { name: role.name });
  return { deleted: true };
};

/* ---------------- Team ---------------- */

const MEMBER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  phoneNumber: true,
  isActive: true,
  twoFactorEnabled: true,
  twoFactorMethod: true,
  twoFactorEnabledAt: true,
  lastActiveAt: true,
  createdAt: true,
  adminRoleId: true,
  adminRole: { select: ROLE_SELECT },
  invitedBy: { select: { id: true, fullName: true } },
} as const;

type MemberRow = {
  id: string;
  fullName: string;
  email: string | null;
  phoneNumber: string;
  isActive: boolean | null;
  twoFactorEnabled: boolean;
  twoFactorMethod: string | null;
  twoFactorEnabledAt: Date | null;
  lastActiveAt: Date | null;
  createdAt: Date | null;
  adminRole: RoleRow | null;
  invitedBy: { id: string; fullName: string } | null;
};

const memberView = (u: MemberRow) => ({
  id: u.id,
  name: u.fullName,
  email: u.email,
  status: u.isActive === false ? ('suspended' as const) : ('active' as const),
  role: u.adminRole ? { id: u.adminRole.id, name: u.adminRole.name, tint: u.adminRole.tint, is_super: u.adminRole.isSuper } : null,
  two_factor: u.twoFactorEnabled,
  last_active_at: u.lastActiveAt?.toISOString() ?? null,
  joined_at: u.createdAt?.toISOString() ?? null,
});

const inviteState = (i: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }) =>
  i.acceptedAt ? 'accepted' : i.revokedAt ? 'cancelled' : i.expiresAt < new Date() ? 'expired' : 'waiting';

/** Settings › Team: stat cards, Active, Invited and Suspended. */
export const teamOverview = async () => {
  const [members, invites] = await Promise.all([
    prisma.user.findMany({ where: ON_TEAM, select: MEMBER_SELECT, orderBy: { createdAt: 'asc' } }),
    prisma.adminInvite.findMany({
      where: { acceptedAt: null, revokedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        expiresAt: true,
        sentAt: true,
        acceptedAt: true,
        revokedAt: true,
        role: { select: { id: true, name: true, tint: true, isSuper: true } },
        sender: { select: { fullName: true } },
      },
      orderBy: { sentAt: 'desc' },
    }),
  ]);
  const active = members.filter(m => m.isActive !== false);
  const suspended = members.filter(m => m.isActive === false);
  const startOfDay = lagosStartOfDay();
  const suspendedRows = await Promise.all(
    suspended.map(async m => {
      const pause = await pauseDetailsFor({ id: m.id, email: m.email });
      return { ...memberView(m), suspended_at: pause.paused_at, reason: pause.reason };
    })
  );
  const inviteRows = invites.map(i => ({
    id: i.id,
    name: i.fullName,
    email: i.email,
    role: { id: i.role.id, name: i.role.name, tint: i.role.tint, is_super: i.role.isSuper },
    state: inviteState(i) as 'waiting' | 'expired',
    sent_at: i.sentAt.toISOString(),
    expires_at: i.expiresAt.toISOString(),
    invited_by: i.sender?.fullName ?? null,
  }));
  return {
    stats: {
      members: active.length,
      active_today: active.filter(m => m.lastActiveAt && m.lastActiveAt >= startOfDay).length,
      invites_waiting: inviteRows.length,
      invites_expired: inviteRows.filter(i => i.state === 'expired').length,
      without_two_step: active.filter(m => !m.twoFactorEnabled).length,
      suspended: suspended.length,
    },
    members: active.map(memberView),
    invites: inviteRows,
    suspended: suspendedRows,
  };
};

/** Midnight today in Lagos (fixed UTC+1), as a Date. */
const lagosStartOfDay = (now = new Date()) => {
  const lagos = new Date(now.getTime() + 3_600_000);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate()) - 3_600_000);
};
const lagosStartOfMonth = (now = new Date()) => {
  const lagos = new Date(now.getTime() + 3_600_000);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), 1) - 3_600_000);
};

const loadMember = async (id: string) => {
  const user = await prisma.user.findFirst({ where: { id, ...ON_TEAM }, select: MEMBER_SELECT });
  if (!user) throw new TeamError('This person isn’t on the team.', 404);
  return user;
};

/** Active Super admins other than this person. */
const otherSuperAdmins = (exceptId: string) =>
  prisma.user.count({ where: { ...ON_TEAM, isActive: true, id: { not: exceptId }, adminRole: { isSuper: true } } });

/** Can this person do this to that team member? Throws a plain-words reason when not. */
const assertCanActOn = async (actor: Actor, target: MemberRow, what: string) => {
  if (target.id === actor.id) throw new TeamError(`You can’t ${what} yourself. Ask another Super admin.`);
  if (target.adminRole?.isSuper && !actor.isSuper) throw new TeamError(`Only a Super admin can ${what} a Super admin.`);
};

const sessionsOf = async (userId: string, currentSid?: string) => {
  const rows = await prisma.refreshToken.findMany({
    where: { userId, isRevoked: false, expiresAt: { gt: new Date() } },
    select: { id: true, deviceInfo: true, createdAt: true, lastUsedAt: true },
    orderBy: [{ lastUsedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
  });
  return rows.map(r => toSessionView(r, currentSid)).sort((a, b) => Number(b.current) - Number(a.current));
};

/** Member page: header, facts and the Access tab. */
export const memberDetail = async (id: string) => {
  const user = await loadMember(id);
  const [sessions, changesThisMonth, pause] = await Promise.all([
    sessionsOf(id),
    prisma.auditLog.count({ where: { userId: id, action: 'admin_mutation_attempt', createdAt: { gte: lagosStartOfMonth() } } }),
    user.isActive === false ? pauseDetailsFor({ id, email: user.email }) : Promise.resolve(null),
  ]);
  return {
    ...memberView(user),
    phone: user.phoneNumber,
    role: user.adminRole ? roleView(user.adminRole) : null,
    two_factor_method: user.twoFactorEnabled ? user.twoFactorMethod ?? 'email' : null,
    two_factor_enabled_at: user.twoFactorEnabledAt?.toISOString() ?? null,
    invited_by: user.invitedBy?.fullName ?? null,
    changes_this_month: changesThisMonth,
    sessions: sessions.length,
    suspended_at: pause?.paused_at ?? null,
    suspend_reason: pause?.reason ?? null,
  };
};

const SEGMENT_WORDS: Record<string, string> = {
  approve: 'Approved',
  reject: 'Rejected',
  decision: 'Decided',
  'needs-info': 'Asked for more info',
  'number-check': 'Checked the registration number',
  'mark-paid': 'Marked paid',
  'mark-failed': 'Marked failed',
  cancel: 'Cancelled',
  inspection: 'Recorded an inspection',
  'return-received': 'Marked the return received',
  'returned-to-seller': 'Marked returned to the seller',
  'rider-collected': 'Marked collected by the rider',
  'handed-back': 'Marked handed back',
  suspend: 'Suspended',
  'pause-listings': 'Paused listings',
  restore: 'Restored',
  messages: 'Sent a message',
  notes: 'Added a note',
  resolve: 'Resolved',
  close: 'Closed',
  decide: 'Decided',
  'next-step': 'Set the next step',
  'hub-findings': 'Saved hub findings',
  'reopen-store': 'Reopened a store',
  'password-reset': 'Sent a password reset',
  'second-place-offer': 'Offered to the second bidder',
  release: 'Changed app versions',
  maintenance: 'Changed maintenance',
};

const ACTION_WORDS: Record<string, string> = {
  admin_sign_in: 'Signed in',
  admin_permission_denied: 'Was stopped by their role',
  role_created: 'Created a role',
  role_updated: 'Changed a role',
  role_deleted: 'Deleted a role',
  team_invite_sent: 'Invited someone',
  team_invite_resent: 'Sent an invite again',
  team_invite_cancelled: 'Cancelled an invite',
  team_invite_accepted: 'Joined the team',
  team_role_changed: 'Changed someone’s role',
  team_member_removed: 'Removed someone from the team',
  team_member_reactivated: 'Reactivated someone',
  team_signed_out_everywhere: 'Signed someone out everywhere',
  team_two_step_reset: 'Reset someone’s 2-step sign-in',
  password_changed: 'Changed their password',
  backup_codes_made: 'Made new backup codes',
  session_signed_out: 'Signed out a device',
  user_update: 'Changed an account',
};

const AREA_LABEL = Object.fromEntries(ADMIN_AREAS.map(a => [a.key, a.label])) as Record<AdminArea, string>;
const UUIDISH = /^[0-9a-f-]{20,}$/i;

/** One line for the Activity tab: "Disputes · Decided". */
const describeEntry = (e: { action: string; changes: unknown }) => {
  const c = (e.changes ?? {}) as { method?: string; path?: string; code?: string };
  if ((e.action === 'admin_mutation_attempt' || e.action === 'admin_permission_denied') && c.path && c.method) {
    const areas = areasForRequest(c.method, c.path);
    const area = Array.isArray(areas) ? AREA_LABEL[areas[0]] : areas === 'open' ? 'Dashboard' : 'Settings';
    const segments = c.path.split('?')[0].split('/').filter(s => s && !UUIDISH.test(s));
    const last = segments[segments.length - 1] ?? '';
    const verb =
      e.action === 'admin_permission_denied'
        ? c.code === 'TWO_STEP_REQUIRED'
          ? 'Needed 2-step sign-in'
          : 'Was stopped by their role'
        : SEGMENT_WORDS[last] ?? (c.method === 'POST' ? 'Added' : c.method === 'DELETE' ? 'Removed' : 'Changed');
    return { area, text: verb };
  }
  return { area: null, text: ACTION_WORDS[e.action] ?? e.action.replace(/_/g, ' ').replace(/^./, s => s.toUpperCase()) };
};

/** Activity tab: what they did, newest first, a page at a time. */
export const memberActivity = async (id: string, p: Page) => {
  await loadMember(id);
  const where = { userId: id, action: { notIn: ['rate_limit_hit', 'page_load_error'] } };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: { id: true, action: true, changes: true, createdAt: true, ipAddress: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: p.skip,
      take: p.limit,
    }),
    prisma.auditLog.count({ where }),
  ]);
  return {
    total,
    items: rows.map(r => {
      const d = describeEntry(r);
      const c = (r.changes ?? {}) as { method?: string; path?: string };
      return {
        id: r.id,
        action: r.action,
        area: d.area,
        text: d.text,
        detail: c.method && c.path ? `${c.method} ${c.path.replace(/^\/api\/v\d+/, '')}` : null,
        at: r.createdAt?.toISOString() ?? null,
        ip: r.ipAddress ?? null,
      };
    }),
  };
};

/** Sign-ins tab: the devices they're signed in on now. */
export const memberSessions = async (id: string) => {
  await loadMember(id);
  return { sessions: await sessionsOf(id) };
};

/** Sign-ins tab: every time they signed in, newest first, a page at a time. */
export const memberSignInHistory = async (
  id: string,
  p: Page
): Promise<Paged<{ id: string; at: string | null; ip: string | null; device: string }>> => {
  await loadMember(id);
  const where = { userId: id, action: 'admin_sign_in' };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: { id: true, createdAt: true, ipAddress: true, userAgent: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: p.skip,
      take: p.limit,
    }),
    prisma.auditLog.count({ where }),
  ]);
  return {
    total,
    items: rows.map(r => ({ id: r.id, at: r.createdAt?.toISOString() ?? null, ip: r.ipAddress ?? null, device: describeDevice(r.userAgent).name })),
  };
};

export const changeMemberRole = async (req: Request, id: string, roleId: unknown) => {
  const actor = actorOf(req);
  const target = await loadMember(id);
  await assertCanActOn(actor, target, 'change the role of');
  if (typeof roleId !== 'string') throw new TeamError('Pick a role.');
  const role = await prisma.adminRole.findUnique({ where: { id: roleId }, select: ROLE_SELECT });
  if (!role) throw new TeamError('That role no longer exists.', 404);
  if (role.isSuper && !actor.isSuper) throw new TeamError('Only a Super admin can make someone a Super admin.');
  if (role.id === target.adminRole?.id) throw new TeamError(`${target.fullName} is already ${role.name}.`);
  if (target.adminRole?.isSuper && target.isActive !== false && !(await otherSuperAdmins(id))) {
    throw new TeamError('The team needs at least one Super admin. Make someone else Super admin first.');
  }
  await prisma.user.update({ where: { id }, data: { adminRoleId: role.id } });
  await audit(req, 'team_role_changed', 'user', id, { from: target.adminRole?.name ?? null, to: role.name });
  if (target.email) {
    const by = await actorFirstName(req);
    sendTeamRoleChangedEmail(target.email, {
      by,
      from: target.adminRole?.name ?? null,
      to: role.name,
      ...accessChange(target.adminRole, role),
      at: new Date(),
    }).catch(err => logger.error('Role change email failed:', err));
  }
  return memberDetail(id);
};

/** Pause someone's access: signed out at once; they see the reason when they try to sign in. */
export const suspendMember = async (req: Request, id: string, rawReason: unknown) => {
  const actor = actorOf(req);
  const target = await loadMember(id);
  await assertCanActOn(actor, target, 'suspend');
  if (target.isActive === false) throw new TeamError(`${target.fullName} is already suspended.`);
  const reason = cleanText(rawReason, 300);
  if (reason.length < 10) throw new TeamError('Give a reason of at least 10 characters. They see it when they try to sign in.');
  if (target.adminRole?.isSuper && !(await otherSuperAdmins(id))) {
    throw new TeamError('The team needs at least one active Super admin.');
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id }, data: { isActive: false } }),
    prisma.refreshToken.updateMany({ where: { userId: id, isRevoked: false }, data: { isRevoked: true } }),
  ]);
  // The sign-in page reads the reason from this entry (pauseDetailsFor).
  await audit(req, 'user_update', 'user', id, { is_active: false, reason, team: 'suspended' });
  if (target.email) {
    const by = await actorFirstName(req);
    sendTeamSuspendedEmail(target.email, { by, at: new Date(), email: target.email, reason }).catch(err =>
      logger.error('Team suspension email failed:', err)
    );
  }
  return memberDetail(id);
};

export const reactivateMember = async (req: Request, id: string) => {
  const actor = actorOf(req);
  const target = await loadMember(id);
  await assertCanActOn(actor, target, 'reactivate');
  if (target.isActive !== false) throw new TeamError(`${target.fullName} isn’t suspended.`);
  await prisma.user.update({ where: { id }, data: { isActive: true } });
  await audit(req, 'team_member_reactivated', 'user', id, { is_active: true });
  return memberDetail(id);
};

/** Take someone off the team: they can't sign in and drop off the lists. Their history stays. */
export const removeMember = async (req: Request, id: string) => {
  const actor = actorOf(req);
  const target = await loadMember(id);
  await assertCanActOn(actor, target, 'remove');
  if (target.adminRole?.isSuper && target.isActive !== false && !(await otherSuperAdmins(id))) {
    throw new TeamError('The team needs at least one Super admin. Make someone else Super admin first.');
  }
  await prisma.$transaction([
    prisma.user.update({ where: { id }, data: { isActive: false, teamRemovedAt: new Date() } }),
    prisma.refreshToken.updateMany({ where: { userId: id, isRevoked: false }, data: { isRevoked: true } }),
  ]);
  await audit(req, 'team_member_removed', 'user', id, { name: target.fullName, role: target.adminRole?.name ?? null });
  return { removed: true };
};

export const signOutEverywhere = async (req: Request, id: string) => {
  const actor = actorOf(req);
  const target = await loadMember(id);
  if (target.id !== actor.id && target.adminRole?.isSuper && !actor.isSuper) {
    throw new TeamError('Only a Super admin can sign out a Super admin.');
  }
  const { count } = await prisma.refreshToken.updateMany({
    where: { userId: id, isRevoked: false },
    data: { isRevoked: true },
  });
  await audit(req, 'team_signed_out_everywhere', 'user', id, { sessions: count });
  return { signed_out: count };
};

/**
 * Turn their 2-step off (lost phone): they set it up again; money pages close until they do.
 * The admin doing it confirms it's them first.
 */
export const resetTwoStep = async (req: Request, id: string) => {
  await assertConfirmed(req);
  const actor = actorOf(req);
  const target = await loadMember(id);
  await assertCanActOn(actor, target, 'reset 2-step sign-in for');
  if (!target.twoFactorEnabled) throw new TeamError(`${target.fullName} doesn’t have 2-step sign-in on.`);
  await prisma.$transaction(async tx => {
    await tx.user.update({
      where: { id },
      data: { twoFactorEnabled: false, twoFactorMethod: null, totpSecret: null, twoFactorPhone: null, twoFactorEnabledAt: null },
    });
    await forgetTrustedDevices(id, tx);
    await clearBackupCodes(id, tx);
    await tx.refreshToken.updateMany({ where: { userId: id, isRevoked: false }, data: { isRevoked: true } });
  });
  await audit(req, 'team_two_step_reset', 'user', id, {});
  if (target.email) {
    const by = await actorFirstName(req);
    sendTeamTwoStepResetEmail(target.email, { by, at: new Date() }).catch(err =>
      logger.error('Team 2-step reset email failed:', err)
    );
  }
  return memberDetail(id);
};

/** Sign one of their devices out (member Sign-ins tab, or your own in My account). */
export const endSession = async (req: Request, userId: string, sessionId: string) => {
  const actor = actorOf(req);
  if (userId !== actor.id) {
    const target = await loadMember(userId);
    if (target.adminRole?.isSuper && !actor.isSuper) throw new TeamError('Only a Super admin can sign out a Super admin.');
  }
  const { count } = await prisma.refreshToken.updateMany({
    where: { id: sessionId, userId, isRevoked: false },
    data: { isRevoked: true },
  });
  if (!count) throw new TeamError('That device is already signed out.', 404);
  await audit(req, 'session_signed_out', 'user', userId, { session: sessionId });
  return { signed_out: 1 };
};

/* ---------------- Invites ---------------- */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** What the email lists under "As Hub staff you can:" — the areas the role manages. */
const canList = (role: RoleRow) => {
  const permissions = cleanPermissions(role.permissions);
  return ADMIN_AREAS.filter(a => accessFor({ is_super: role.isSuper, permissions }, a.key) === 'manage').map(a => a.description);
};

const inviteEmail = (
  role: RoleRow,
  inviter: string,
  link: string,
  to?: { email: string; fullName?: string | null; expiresAt?: Date | null }
) =>
  buildTeamInviteEmail({
    inviter: firstName(inviter),
    name: to?.fullName ?? null,
    role: role.name,
    can: role.isSuper ? ['Everything, including team, fees and roles'] : canList(role),
    link,
    hours: TEAM_INVITE_HOURS,
    email: to?.email ?? null,
    expiresAt: to?.expiresAt ?? null,
  });

/** "Abdulbasit": the admin doing it, as the email names them. */
const actorFirstName = async (req: Request) => {
  const me = await prisma.user.findUnique({ where: { id: req.user!.user_id }, select: { fullName: true } });
  return me?.fullName ? firstName(me.fullName) : 'A Super admin';
};

const LEVEL = { none: 0, view: 1, manage: 2 } as const;

/** What a role change gives and takes away, in the invite email's words ("Check new listings before they go live"). */
const accessChange = (from: RoleRow | null | undefined, to: RoleRow) => {
  const level = (r: RoleRow | null | undefined, key: (typeof ADMIN_AREAS)[number]['key']) =>
    r ? accessFor({ is_super: r.isSuper, permissions: cleanPermissions(r.permissions) }, key) : 'none';
  const canNow: string[] = [];
  const canNoLonger: string[] = [];
  for (const a of ADMIN_AREAS) {
    const before = level(from, a.key);
    const after = level(to, a.key);
    if (LEVEL[after] > LEVEL[before]) canNow.push(after === 'manage' ? a.description : `See ${a.label}`);
    else if (LEVEL[after] < LEVEL[before]) canNoLonger.push(after === 'view' ? a.description : `Open ${a.label}`);
  }
  return { canNow, canNoLonger };
};

/** Invite › Email preview (the real email, with "#" for the link). */
export const invitePreview = async (req: Request, roleId: unknown) => {
  if (typeof roleId !== 'string') throw new TeamError('Pick a role.');
  const role = await prisma.adminRole.findUnique({ where: { id: roleId }, select: ROLE_SELECT });
  if (!role) throw new TeamError('That role no longer exists.', 404);
  const me = await prisma.user.findUnique({ where: { id: req.user!.user_id }, select: { fullName: true } });
  return inviteEmail(role, me?.fullName ?? 'Our team', '#');
};

const sendInvite = async (
  req: Request,
  invite: { email: string; fullName?: string | null },
  role: RoleRow,
  token: string,
  expiresAt: Date
) => {
  const me = await prisma.user.findUnique({ where: { id: req.user!.user_id }, select: { fullName: true } });
  const link = `${config.frontendUrl.replace(/\/+$/, '')}/invite/${token}`;
  if (config.nodeEnv === 'development') logger.info(`[DEV] Team invite link for ${invite.email}: ${link}`);
  return sendBuiltEmail(invite.email, inviteEmail(role, me?.fullName ?? 'Our team', link, { ...invite, expiresAt }));
};

const newToken = () => {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + TEAM_INVITE_HOURS * 3_600_000) };
};

export const createInvite = async (req: Request, body: { full_name?: unknown; email?: unknown; role_id?: unknown }) => {
  const actor = actorOf(req);
  const fullName = cleanText(body.full_name, 255);
  const email = cleanText(body.email, 255).toLowerCase();
  if (fullName.length < 2) throw new TeamError('Add their full name.');
  if (!EMAIL.test(email)) throw new TeamError('Enter their work email, like name@gadgetsbidding.com.');
  if (typeof body.role_id !== 'string') throw new TeamError('Pick a role.');
  const role = await prisma.adminRole.findUnique({ where: { id: body.role_id }, select: ROLE_SELECT });
  if (!role) throw new TeamError('That role no longer exists.', 404);
  if (role.isSuper && !actor.isSuper) throw new TeamError('Only a Super admin can invite a Super admin.');

  const existing = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { role: true, teamRemovedAt: true, deletedAt: true },
  });
  if (existing && !existing.deletedAt) {
    if (existing.role === 'admin' && !existing.teamRemovedAt) throw new TeamError('This person is already on the team.');
    if (existing.role !== 'admin') {
      throw new TeamError('This email belongs to a buyer or seller account. Use their work email instead.');
    }
  }
  const open = await prisma.adminInvite.findFirst({
    where: { email: { equals: email, mode: 'insensitive' }, acceptedAt: null, revokedAt: null },
    select: { id: true, expiresAt: true },
  });
  if (open && open.expiresAt > new Date()) {
    throw new TeamError('There’s already an invite waiting for this email. Send it again from Team › Invited.');
  }

  const { token, tokenHash, expiresAt } = newToken();
  const invite = await prisma.$transaction(async tx => {
    if (open) await tx.adminInvite.update({ where: { id: open.id }, data: { revokedAt: new Date() } });
    return tx.adminInvite.create({
      data: { email, fullName, roleId: role.id, tokenHash, invitedBy: actor.id, expiresAt },
      select: { id: true, email: true, fullName: true },
    });
  });
  const sent = await sendInvite(req, invite, role, token, expiresAt);
  await audit(req, 'team_invite_sent', 'admin_invite', invite.id, { email, role: role.name, email_sent: sent });
  return { id: invite.id, email, email_sent: sent, expires_at: expiresAt.toISOString() };
};

/** A new link (the old one stops working) and 72 more hours. */
export const resendInvite = async (req: Request, id: string) => {
  const actor = actorOf(req);
  const invite = await prisma.adminInvite.findUnique({ where: { id }, include: { role: { select: ROLE_SELECT } } });
  if (!invite || invite.acceptedAt || invite.revokedAt) throw new TeamError('This invite is no longer open.', 404);
  if (invite.role.isSuper && !actor.isSuper) throw new TeamError('Only a Super admin can invite a Super admin.');
  const { token, tokenHash, expiresAt } = newToken();
  await prisma.adminInvite.update({ where: { id }, data: { tokenHash, expiresAt, sentAt: new Date() } });
  const sent = await sendInvite(req, invite, invite.role, token, expiresAt);
  await audit(req, 'team_invite_resent', 'admin_invite', id, { email: invite.email, email_sent: sent });
  return { id, email: invite.email, email_sent: sent, expires_at: expiresAt.toISOString() };
};

export const cancelInvite = async (req: Request, id: string) => {
  const { count } = await prisma.adminInvite.updateMany({
    where: { id, acceptedAt: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (!count) throw new TeamError('This invite is no longer open.', 404);
  await audit(req, 'team_invite_cancelled', 'admin_invite', id, {});
  return { cancelled: true };
};

const loadInviteByToken = async (token: string) => {
  const invite = await prisma.adminInvite.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { role: { select: ROLE_SELECT }, sender: { select: { fullName: true } } },
  });
  if (!invite) {
    throw new TeamError('This invite link doesn’t work. Ask whoever invited you to send a new one.', 404, 'INVITE_NOT_FOUND');
  }
  const by = invite.sender ? firstName(invite.sender.fullName) : 'our team';
  if (invite.acceptedAt) throw new TeamError('This invite has already been used. Sign in instead.', 410, 'INVITE_USED');
  if (invite.revokedAt) throw new TeamError(`This invite was cancelled. Ask ${by} if you still need access.`, 410, 'INVITE_CANCELLED');
  if (invite.expiresAt < new Date()) {
    throw new TeamError(`This invite has expired. Ask ${by} to send a new one.`, 410, 'INVITE_EXPIRED');
  }
  return invite;
};

/** The invite page: who invited them, as what. */
export const readInvite = async (token: string) => {
  const invite = await loadInviteByToken(token);
  return {
    email: invite.email,
    full_name: invite.fullName,
    role: { name: invite.role.name, description: invite.role.description },
    can: invite.role.isSuper ? ['Everything, including team, fees and roles'] : canList(invite.role),
    invited_by: invite.sender?.fullName ?? null,
    expires_at: invite.expiresAt.toISOString(),
  };
};

/** Accept: set a name, phone and password; signs them in (2-step set-up comes next on the page). */
export const acceptInvite = async (
  token: string,
  body: { full_name?: unknown; phone_number?: unknown; password?: unknown },
  client: ClientInfo,
  req: Request
) => {
  const invite = await loadInviteByToken(token);
  const fullName = cleanText(body.full_name, 255) || invite.fullName;
  const password = typeof body.password === 'string' ? body.password : '';
  const problem = teamPasswordProblem(password);
  if (problem) throw new TeamError(problem);
  const rawPhone = cleanText(body.phone_number, 20).replace(/[\s-]/g, '');
  // Nigerian mobiles only (+999 test numbers outside production).
  const phone = acceptablePhone(rawPhone);
  if (!phone) throw new TeamError('Enter a Nigerian mobile number, like 0803 123 4567.');
  const local = phone.startsWith('+234') ? `0${phone.slice(4)}` : phone;

  const existing = await prisma.user.findFirst({
    where: { email: { equals: invite.email, mode: 'insensitive' } },
    select: { id: true, role: true, teamRemovedAt: true, deletedAt: true },
  });
  if (existing && !existing.deletedAt && (existing.role !== 'admin' || !existing.teamRemovedAt)) {
    throw new TeamError('This email already has an account. Ask whoever invited you to use another email.', 409);
  }
  const phoneOwner = await prisma.user.findFirst({
    where: { phoneNumber: { in: [phone, local, rawPhone] }, ...(existing ? { id: { not: existing.id } } : {}) },
    select: { id: true },
  });
  if (phoneOwner) throw new TeamError('This phone number is on another account. Use a different one.', 409);

  const passwordHash = await hashPassword(password);
  const user = await prisma.$transaction(async tx => {
    // Claim the invite once: a second tab or a cancel at the same moment loses cleanly.
    const claimed = await tx.adminInvite.updateMany({
      where: { id: invite.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { acceptedAt: new Date() },
    });
    if (!claimed.count) throw new TeamError('This invite is no longer open. Ask for a new one.', 410, 'INVITE_USED');

    const data = {
      fullName,
      phoneNumber: phone,
      passwordHash,
      role: 'admin',
      adminRoleId: invite.roleId,
      invitedById: invite.invitedBy,
      isVerified: true,
      isActive: true,
      teamRemovedAt: null,
    };
    const row = existing
      ? await tx.user.update({
          where: { id: existing.id },
          // Coming back after being removed: a fresh start for 2-step and devices.
          data: { ...data, twoFactorEnabled: false, twoFactorMethod: null, totpSecret: null, twoFactorPhone: null, twoFactorEnabledAt: null },
        })
      : await tx.user.create({
          data: { ...data, email: invite.email, wallet: { create: { balance: 0, currency: 'NGN' } } },
        });
    if (existing) {
      await tx.refreshToken.updateMany({ where: { userId: row.id, isRevoked: false }, data: { isRevoked: true } });
      await forgetTrustedDevices(row.id, tx);
      await clearBackupCodes(row.id, tx);
    }
    await tx.adminInvite.update({ where: { id: invite.id }, data: { acceptedUserId: row.id } });
    const tokens = await issueTokensForUser(row, tx, client);
    return { row, tokens };
  });
  await recordAuditEvent({
    req,
    userId: user.row.id,
    action: 'team_invite_accepted',
    resourceType: 'admin_invite',
    resourceId: invite.id,
    changes: { role: invite.role.name },
  }).catch(() => {});
  return { ...user.tokens, user: toPublicUser(user.row) };
};

/* ---------------- My account ---------------- */

export const myAccount = async (userId: string, sid?: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: MEMBER_SELECT });
  if (!user) throw new TeamError('Account not found', 404);
  const [sessions, codes, firstAdmin] = await Promise.all([
    sessionsOf(userId, sid),
    backupCodesLeft(userId),
    prisma.user.findFirst({ where: { role: 'admin' }, orderBy: { createdAt: 'asc' }, select: { id: true } }),
  ]);
  const role = user.adminRole ? roleView(user.adminRole) : null;
  return {
    id: user.id,
    name: user.fullName,
    email: user.email,
    phone: user.phoneNumber,
    joined_at: user.createdAt?.toISOString() ?? null,
    first_account: !user.invitedBy && firstAdmin?.id === user.id,
    invited_by: user.invitedBy?.fullName ?? null,
    role,
    /** Every area and this person's level, for hiding pages they can't open. */
    access: Object.fromEntries(
      ADMIN_AREAS.map(a => [a.key, role ? accessFor({ is_super: role.is_super, permissions: role.permissions }, a.key) : 'none'])
    ) as Record<AdminArea, 'none' | 'view' | 'manage'>,
    two_factor: {
      enabled: user.twoFactorEnabled,
      method: user.twoFactorEnabled ? user.twoFactorMethod ?? 'email' : null,
      enabled_at: user.twoFactorEnabledAt?.toISOString() ?? null,
      backup_codes_left: codes.left,
      backup_codes_total: codes.total,
    },
    sessions,
  };
};

export const changeMyPassword = async (req: Request, body: { current_password?: unknown; new_password?: unknown }) => {
  const userId = req.user!.user_id;
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  const next = typeof body.new_password === 'string' ? body.new_password : '';
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  if (!user) throw new TeamError('Account not found', 404);
  // Same per-account limit as "Confirm it's you": 5 wrong in 15 minutes locks it for 15 minutes.
  try {
    await checkPassword(userId, current, user.passwordHash);
  } catch (error) {
    if (!(error instanceof ReauthError)) throw error;
    throw new TeamError(error.code === 'REAUTH_LOCKED' ? error.message : 'Your current password didn’t match. Try again.');
  }
  const problem = teamPasswordProblem(next);
  if (problem) throw new TeamError(problem);
  if (await comparePassword(next, user.passwordHash)) throw new TeamError('Choose a password you haven’t used here before.');
  const passwordHash = await hashPassword(next);
  // Every other device has to sign in with the new password; this one stays signed in.
  const signedOut = await prisma.$transaction(async tx => {
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    const r = await tx.refreshToken.updateMany({
      where: { userId, isRevoked: false, ...(req.user?.sid ? { id: { not: req.user.sid } } : {}) },
      data: { isRevoked: true },
    });
    return r.count;
  });
  await audit(req, 'password_changed', 'user', userId, { other_devices_signed_out: signedOut });
  return { signed_out: signedOut };
};

export const signOutOtherDevices = async (req: Request) => {
  const userId = req.user!.user_id;
  const { count } = await prisma.refreshToken.updateMany({
    where: { userId, isRevoked: false, ...(req.user?.sid ? { id: { not: req.user.sid } } : {}) },
    data: { isRevoked: true },
  });
  await audit(req, 'session_signed_out', 'user', userId, { other_devices: count });
  return { signed_out: count };
};

/**
 * New backup codes (the old ones stop working). Needs 2-step on and "Confirm it's you" (password and
 * the 2-step code). The first set is made with the authenticator confirm instead (POST /auth/2fa/confirm).
 */
export const newBackupCodes = async (req: Request) => {
  const userId = req.user!.user_id;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true } });
  if (!user) throw new TeamError('Account not found', 404);
  if (!user.twoFactorEnabled) throw new TeamError('Turn on 2-step sign-in first.');
  await assertConfirmed(req);
  const codes = await makeBackupCodes(userId);
  await audit(req, 'backup_codes_made', 'user', userId, { count: codes.length });
  return { codes };
};

/* ---------------- Approvals ---------------- */

/** Roles › Approvals: changes waiting for a second admin (suspending or pausing sellers with live auctions or escrow). */
export const pendingApprovals = async () => {
  const rows = await prisma.accountRestriction.findMany({
    where: { status: 'pending' },
    select: {
      id: true,
      kind: true,
      reason: true,
      note: true,
      until: true,
      closeStore: true,
      createdAt: true,
      user: { select: { id: true, fullName: true, email: true, role: true } },
      requester: { select: { id: true, fullName: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const { reasonLabel } = await import('./people.service');
  return rows.map(r => ({
    id: r.id,
    kind: r.kind as 'suspend' | 'pause_listings',
    reason: reasonLabel(r.kind, r.reason),
    note: r.note,
    until: r.until?.toISOString() ?? null,
    close_store: r.closeStore,
    asked_at: r.createdAt.toISOString(),
    person: { id: r.user.id, name: r.user.fullName, email: r.user.email, type: r.user.role === 'seller' ? 'seller' : 'buyer' },
    asked_by: r.requester ? { id: r.requester.id, name: r.requester.fullName } : null,
  }));
};

/**
 * For PATCH /admin/users/:id (the old Users screen): team accounts are only changed in Settings › Team,
 * where the role, last-Super-admin and who-may-change-whom rules live.
 */
export const assertTeamChangeAllowed = async (_req: Request, targetId: string, body: { role?: unknown; is_active?: unknown }) => {
  const target = await prisma.user.findUnique({ where: { id: targetId }, select: { role: true } });
  if (target?.role === 'admin' && (body.role !== undefined || body.is_active !== undefined)) {
    throw new TeamError('Change team accounts in Settings › Team: suspend, reactivate, change role or remove them there.', 403, 'PERMISSION_DENIED');
  }
  if (body.role === 'admin' && target?.role !== 'admin') {
    throw new TeamError('Add team members with Settings › Invite, so they get a role and set up 2-step sign-in.');
  }
};
