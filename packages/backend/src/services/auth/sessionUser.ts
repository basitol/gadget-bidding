import prisma from '../../config/prisma';

/**
 * Who an access token belongs to, read fresh on every request (HTTP authenticate() and the socket
 * handshake): the role and whether the account is on come from the database, never from the token,
 * so a role change or a suspension counts at the next request. The session the token names (`sid`)
 * is checked in the same query: a signed-out session ends its access tokens at once.
 *
 * One query. Times are compared in SQL (the columns are UTC wall-clock TIMESTAMP).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** "Last seen" (session) and "last active" (person) are written at most this often. */
export const SEEN_EVERY_MINUTES = 5;

export type SessionUser = {
  id: string;
  isActive: boolean | null;
  /** Deleted (Delete my account, our team, or a store owner's deletion for their staff). */
  deleted: boolean;
  role: string;
  email: string | null;
  phoneNumber: string;
  twoFactorEnabled: boolean;
  /** "Last active" is due a write. */
  activeStale: boolean;
  adminRole: { id: string; isSuper: boolean; permissions: unknown } | null;
  /** The session the token names. null: the token names none, or it's not this account's. */
  session: { live: boolean; seenStale: boolean } | null;
};

type Row = {
  id: string;
  is_active: boolean | null;
  deleted: boolean;
  role: string;
  email: string | null;
  phone_number: string;
  two_factor_enabled: boolean;
  active_stale: boolean;
  admin_role_id: string | null;
  admin_is_super: boolean | null;
  admin_permissions: unknown;
  session_id: string | null;
  session_live: boolean | null;
  session_seen_stale: boolean | null;
};

export const loadSessionUser = async (userId: string, sid?: string): Promise<SessionUser | null> => {
  if (!isUuid(userId)) return null;
  const sessionId = isUuid(sid) ? sid : null;
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT u.id, u.is_active, (u.deleted_at IS NOT NULL) AS deleted, u.role, u.email, u.phone_number, u.two_factor_enabled,
           (u.last_active_at IS NULL
             OR u.last_active_at < (now() AT TIME ZONE 'UTC') - ${SEEN_EVERY_MINUTES}::int * interval '1 minute') AS active_stale,
           r.id AS admin_role_id, r.is_super AS admin_is_super, r.permissions AS admin_permissions,
           s.id AS session_id,
           (COALESCE(s.is_revoked, false) = false AND s.expires_at > (now() AT TIME ZONE 'UTC')) AS session_live,
           (s.last_used_at IS NULL
             OR s.last_used_at < (now() AT TIME ZONE 'UTC') - ${SEEN_EVERY_MINUTES}::int * interval '1 minute') AS session_seen_stale
      FROM users u
      LEFT JOIN admin_roles r ON r.id = u.admin_role_id
      LEFT JOIN refresh_tokens s ON s.id = ${sessionId}::uuid AND s.user_id = u.id
     WHERE u.id = ${userId}::uuid
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    isActive: row.is_active,
    deleted: !!row.deleted,
    role: row.role,
    email: row.email,
    phoneNumber: row.phone_number,
    twoFactorEnabled: !!row.two_factor_enabled,
    activeStale: !!row.active_stale,
    adminRole: row.admin_role_id
      ? { id: row.admin_role_id, isSuper: !!row.admin_is_super, permissions: row.admin_permissions }
      : null,
    session: row.session_id ? { live: !!row.session_live, seenStale: !!row.session_seen_stale } : null,
  };
};

/** Never waited on: "last active" and the session's "last seen". */
export const touchSession = (user: SessionUser, sid?: string) => {
  if (user.activeStale) {
    prisma.user.update({ where: { id: user.id }, data: { lastActiveAt: new Date() } }).catch(() => {});
  }
  if (sid && user.session?.seenStale) {
    prisma.refreshToken.update({ where: { id: sid }, data: { lastUsedAt: new Date() } }).catch(() => {});
  }
};
