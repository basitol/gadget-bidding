import { Request } from 'express';
import prisma from '../../config/prisma';

/**
 * After an email, phone or 2-step change: every other session of this account is signed out. Their
 * refresh tokens stop working and, because access tokens carry `sid`, authenticate() refuses those at
 * the next request. The session that made the change stays (`keepSid`); without one (tokens from
 * before sessions had ids) every session ends. Returns how many were signed out.
 */
export const signOutOtherSessions = async (
  userId: string,
  keepSid?: string,
  db: Pick<typeof prisma, 'refreshToken'> = prisma
): Promise<number> => {
  const r = await db.refreshToken.updateMany(otherSessionsRevoke(userId, keepSid));
  return r.count;
};

/** The same, as arguments for `refreshToken.updateMany` (for a batch transaction). */
export const otherSessionsRevoke = (userId: string, keepSid?: string) => ({
  where: { userId, isRevoked: false, ...(keepSid ? { id: { not: keepSid } } : {}) },
  data: { isRevoked: true },
});

/**
 * Sign-in sessions (one refresh_tokens row each) for "Where you're signed in". The row keeps the
 * browser's user agent and IP from sign-in; we don't look up places from IPs, so "Where" is the IP.
 */

export type ClientInfo = { ip?: string; user_agent?: string };

/** What a sign-in request tells us about the device. */
export const clientOf = (req: Request): ClientInfo => ({
  ip: (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || undefined,
  user_agent: req.get('user-agent')?.slice(0, 300) || undefined,
});

const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

const SYSTEMS: [RegExp, string, 'computer' | 'phone' | 'tablet'][] = [
  [/iPad/, 'iPad', 'tablet'],
  [/iPhone|iPod/, 'iPhone', 'phone'],
  [/Android.*Mobile/, 'Android', 'phone'],
  [/Android/, 'Android tablet', 'tablet'],
  [/Windows/, 'Windows', 'computer'],
  [/Mac OS X|Macintosh/, 'macOS', 'computer'],
  [/CrOS/, 'ChromeOS', 'computer'],
  [/Linux/, 'Linux', 'computer'],
];

/** "Chrome on macOS" and what kind of device, from a user agent. Unknown parts are left out. */
export const describeDevice = (userAgent?: string | null): { name: string; kind: 'computer' | 'phone' | 'tablet' | null } => {
  if (!userAgent) return { name: 'Unknown device', kind: null };
  if (/okhttp|Expo|GadgetBid|Dalvik|CFNetwork/i.test(userAgent) && !/Mozilla/.test(userAgent)) {
    return { name: 'Gadgets Bidding app', kind: 'phone' };
  }
  const browser = BROWSERS.find(([re]) => re.test(userAgent))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(userAgent));
  const name = browser && system ? `${browser} on ${system[1]}` : browser || system?.[1] || 'Unknown device';
  return { name, kind: system?.[2] ?? null };
};

/** Read what sign-in saved in refresh_tokens.device_info. */
export const readClient = (deviceInfo: unknown): ClientInfo => {
  if (!deviceInfo || typeof deviceInfo !== 'object') return {};
  const d = deviceInfo as Record<string, unknown>;
  return {
    ip: typeof d.ip === 'string' ? d.ip : undefined,
    user_agent: typeof d.user_agent === 'string' ? d.user_agent : undefined,
  };
};

/** A session as the dashboard shows it. */
export const toSessionView = (
  row: { id: string; deviceInfo: unknown; createdAt: Date | null; lastUsedAt: Date | null },
  currentSid?: string
) => {
  const client = readClient(row.deviceInfo);
  const device = describeDevice(client.user_agent);
  return {
    id: row.id,
    device: device.name,
    kind: device.kind,
    ip: client.ip ?? null,
    signed_in_at: row.createdAt?.toISOString() ?? null,
    last_seen_at: (row.lastUsedAt ?? row.createdAt)?.toISOString() ?? null,
    current: !!currentSid && row.id === currentSid,
  };
};
