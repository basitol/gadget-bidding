import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { hashDeviceId } from '../auth/trustedDevices';
import { upsertRiskFlag } from './risk.service';

/**
 * Accounts that look like the same person (fraud, owner's rule 2026-12-02):
 *  - device: the same phone (a hash of the app's install id, from X-Device-Id on every request
 *    and from 2-step's trusted phones);
 *  - card: the same saved card (Paystack's card signature is the same for one card on any account);
 *  - phone: the same phone number (sign-in, 2-step texts or a delivery address).
 * Sharing is flagged for admins (user_risk_flags), never blocked. Bidding on a listing from the
 * seller's own phone or card is refused separately (bidding.service assertCanBid).
 */

export type LinkKind = 'device' | 'card' | 'phone';

/** The header the app sends on every request (a random id per install, kept on the phone). */
export const DEVICE_ID_HEADER = 'x-device-id';

/** The hash we store for an X-Device-Id value, or undefined when it's missing or malformed. */
export const deviceHashFromHeader = (raw: unknown): string | undefined => {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length < 8 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) return undefined;
  return hashDeviceId(value);
};

/* ---------------- Phones each account uses ---------------- */

/** A device is written at most this often per account (per server), so most requests write nothing. */
const SEEN_EVERY_MS = 60 * 60_000;
const MAX_REMEMBERED = 20_000;
const lastWrite = new Map<string, number>();

/**
 * Remember that this account used the app on this phone. Never throws and never delays the
 * request. The first time an account shows up on a phone, accounts sharing it are flagged.
 */
export const recordDevice = async (userId: string, deviceHash: string, now = Date.now()): Promise<void> => {
  const key = `${userId}:${deviceHash}`;
  const last = lastWrite.get(key);
  if (last !== undefined && now - last < SEEN_EVERY_MS) return;
  if (lastWrite.size >= MAX_REMEMBERED) lastWrite.clear();
  lastWrite.set(key, now);
  try {
    const rows = await prisma.$queryRaw<{ inserted: boolean }[]>`
      INSERT INTO user_devices (user_id, device_hash, first_seen_at, last_seen_at)
      VALUES (${userId}::uuid, ${deviceHash}, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
      ON CONFLICT (user_id, device_hash) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
      RETURNING (xmax = 0) AS inserted`;
    if (rows[0]?.inserted) await flagLinkedAccounts(userId);
  } catch (error) {
    lastWrite.delete(key);
    // A deleted account's token still in use (foreign key), or the database is busy: try next time.
    logger.debug('Could not record device', { message: (error as Error).message });
  }
};

/* ---------------- Who shares what ---------------- */

export type AccountLink = { userId: string; kind: LinkKind; otherId: string };

/**
 * Every other account sharing a phone, card or phone number with any of `userIds`.
 * Phone numbers compare on their last 10 digits ("0803…" and "+234803…" are the same number).
 */
export const linkedAccounts = async (userIds: string[]): Promise<AccountLink[]> => {
  if (!userIds.length) return [];
  const rows = await prisma.$queryRaw<{ user_id: string; kind: LinkKind; other_id: string }[]>`
    WITH sig AS (
      SELECT user_id, 'device'::text AS kind, device_hash::text AS v FROM user_devices
      UNION SELECT user_id, 'device', device_hash FROM trusted_devices
      UNION SELECT user_id, 'card', signature FROM saved_cards
      UNION SELECT id, 'phone', right(regexp_replace(phone_number, '[^0-9]', '', 'g'), 10) FROM users
      UNION SELECT id, 'phone', right(regexp_replace(two_factor_phone, '[^0-9]', '', 'g'), 10) FROM users
        WHERE two_factor_phone IS NOT NULL
      UNION SELECT user_id, 'phone', right(regexp_replace(phone_number, '[^0-9]', '', 'g'), 10) FROM user_addresses
    ),
    mine AS (
      SELECT * FROM sig
      WHERE user_id = ANY(${userIds}::uuid[]) AND (kind <> 'phone' OR length(v) = 10)
    )
    SELECT DISTINCT m.user_id::text AS user_id, m.kind, s.user_id::text AS other_id
    FROM mine m
    JOIN sig s ON s.kind = m.kind AND s.v = m.v AND s.user_id <> m.user_id`;
  return rows.map(r => ({ userId: r.user_id, kind: r.kind, otherId: r.other_id }));
};

const FLAGS: Record<LinkKind, { type: 'shared_device' | 'shared_card' | 'shared_phone'; severity: 'high' | 'medium'; what: string }> = {
  device: { type: 'shared_device', severity: 'high', what: 'the same phone' },
  card: { type: 'shared_card', severity: 'high', what: 'the same card' },
  phone: { type: 'shared_phone', severity: 'medium', what: 'the same phone number' },
};

const plural = (n: number) => `${n} other account${n === 1 ? '' : 's'}`;

/** The admin flag text: "Uses the same phone as 2 other accounts." */
export const linkFlagReason = (kind: LinkKind, others: number) => `Uses ${FLAGS[kind].what} as ${plural(others)}.`;

/**
 * Flag this account and every account it shares a phone, card or number with (for admins; nothing
 * is blocked). Run when an account shows up on a new phone or saves a card. Never throws.
 */
export const flagLinkedAccounts = async (userId: string): Promise<void> => {
  try {
    const direct = await linkedAccounts([userId]);
    if (!direct.length) return;
    const everyone = [userId, ...new Set(direct.map(l => l.otherId))];
    const links = await linkedAccounts(everyone);
    const byUserKind = new Map<string, Set<string>>();
    for (const l of links) {
      const k = `${l.userId}|${l.kind}`;
      byUserKind.set(k, (byUserKind.get(k) ?? new Set()).add(l.otherId));
    }
    for (const [k, others] of byUserKind) {
      const [id, kind] = k.split('|') as [string, LinkKind];
      const flag = FLAGS[kind];
      await upsertRiskFlag(id, flag.type, flag.severity, linkFlagReason(kind, others.size), others.size);
    }
  } catch (error) {
    logger.error('Could not flag linked accounts:', error);
  }
};

/* ---------------- One auction: the seller against its bidders ---------------- */

/**
 * For the admin's fair-bidding checks: which bidders share a phone or a saved card with the seller
 * (or the seller's store staff), and whether the seller has any phone or card on record at all.
 */
export const sellerLinksFor = async (sellerId: string, bidderIds: string[]) => {
  const rows = await prisma.$queryRaw<
    { seller_devices: number; seller_cards: number; device_ids: string[] | null; card_ids: string[] | null }[]
  >`
    WITH seller_ids AS (
      SELECT ${sellerId}::uuid AS id
      UNION SELECT user_id FROM store_staff WHERE seller_id = ${sellerId}::uuid AND user_id IS NOT NULL
    ),
    dev AS (
      SELECT user_id, device_hash FROM user_devices
      UNION SELECT user_id, device_hash FROM trusted_devices
    ),
    seller_dev AS (SELECT DISTINCT device_hash FROM dev WHERE user_id IN (SELECT id FROM seller_ids)),
    seller_card AS (SELECT DISTINCT signature FROM saved_cards WHERE user_id = ${sellerId}::uuid)
    SELECT
      (SELECT count(*) FROM seller_dev)::int AS seller_devices,
      (SELECT count(*) FROM seller_card)::int AS seller_cards,
      (SELECT array_agg(DISTINCT d.user_id::text) FROM dev d JOIN seller_dev s USING (device_hash)
        WHERE d.user_id = ANY(${bidderIds}::uuid[])) AS device_ids,
      (SELECT array_agg(DISTINCT c.user_id::text) FROM saved_cards c JOIN seller_card s USING (signature)
        WHERE c.user_id = ANY(${bidderIds}::uuid[])) AS card_ids`;
  const r = rows[0];
  return {
    sellerHasDevice: (r?.seller_devices ?? 0) > 0,
    sellerHasCard: (r?.seller_cards ?? 0) > 0,
    sameDevice: new Set(r?.device_ids ?? []),
    sameCard: new Set(r?.card_ids ?? []),
  };
};

/** Bidders on one auction who share a phone, card or number with another of its bidders. */
export const linkedBidders = async (bidderIds: string[]): Promise<Map<string, Set<string>>> => {
  const linked = new Map<string, Set<string>>();
  if (bidderIds.length < 2) return linked;
  const inAuction = new Set(bidderIds);
  for (const l of await linkedAccounts(bidderIds)) {
    if (!inAuction.has(l.otherId)) continue;
    linked.set(l.userId, (linked.get(l.userId) ?? new Set()).add(l.otherId));
  }
  return linked;
};
