/**
 * Admin Listing review: the queue (Waiting · Live · Changes requested · Rejected), one listing as
 * our team reviews it, and the three decisions. getListingForReview is the only place the full
 * IMEI / serial leaves the database.
 *
 * Times: gadgets.updated_at and listing_reviews.* are stamped with the session's NOW(), so they are
 * read here as `::timestamptz` and compared with NOW() in SQL (BUGS.md › Patterns #1).
 */
import prisma from '../../config/prisma';
import { query } from '../../config/database';
import { Prisma } from '../../generated/prisma';
import {
  changeRequestText,
  cleanChangeReasons,
  cleanChecklist,
  listingDisclosures,
  profileByKey,
} from '@gadget-bidding/shared';
import { sellerCode } from '../buyer/sellerSummary.service';
import { duplicateFlags, identifierMatches, identifierSearchHashes, rangeOf } from '../gadget/listing.service';
import { lookupAvailable } from '../gadget/deviceLookup.service';
import { inspectionPassed } from '../order/order.service';
import * as gadgetService from '../gadget/gadget.service';
import { automaticChecks, compareRows, topCheck, type ChecksInput, type PriceRange } from './listingChecks';
import { Page, Paged } from './paging';
import { dueSoonBefore, overdueBefore, queueSummary as targetSummary, reviewTiming } from './reviewTargets';

const num = (v: unknown) => (v == null ? null : Number(v));
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export class ReviewError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

/* ------------------------------------------------------------------ */
/* Price ranges                                                        */
/* ------------------------------------------------------------------ */

/** The listing has a replaced part, so it's compared with repaired sales (as the seller's hint was). */
const hasReplacedParts = (specs: unknown) => listingDisclosures(specs as any).some(d => d.label.includes(' replaced · '));

type PriceKey = { id: string; profile: string | null; model: string | null; storage: string | null; replaced: boolean };

/**
 * "Similar sold for" for several listings in one query: our own paid sales of the same kind and
 * model in the last 180 days (same storage when given), with or without replaced parts like this one.
 * Same rule as the seller's price hint (listing.service priceHint).
 */
export const priceRangesFor = async (keys: PriceKey[]): Promise<Map<string, PriceRange>> => {
  const out = new Map<string, PriceRange>();
  const wanted = keys.filter(k => k.profile && k.model && k.model.trim().length >= 2);
  if (!wanted.length) return out;
  const rows = await query<{ profile: string; model: string; storage: string | null; price: string; specifications: any }>(
    `SELECT g.specifications->>'profile' AS profile, lower(trim(g.model)) AS model,
            lower(g.specifications->>'storage') AS storage,
            (o.total_amount - COALESCE(o.delivery_fee, 0)) AS price, g.specifications
     FROM orders o
     JOIN auctions a ON a.id = o.auction_id
     JOIN gadgets g ON g.id = a.gadget_id
     WHERE o.payment_status = 'paid'
       AND o.fulfillment_status IS DISTINCT FROM 'cancelled'
       AND o.created_at >= NOW() - INTERVAL '180 days'
       AND (g.specifications->>'profile', lower(trim(g.model))) IN (
         SELECT * FROM unnest($1::text[], $2::text[])
       )`,
    [wanted.map(k => k.profile), wanted.map(k => k.model!.trim().toLowerCase())]
  );
  for (const k of wanted) {
    const model = k.model!.trim().toLowerCase();
    const storage = k.storage?.trim().toLowerCase() || null;
    const prices = rows
      .filter(r => r.profile === k.profile && r.model === model && (!storage || r.storage === storage))
      .filter(r => hasReplacedParts(r.specifications) === k.replaced)
      .map(r => Number(r.price))
      .filter(p => Number.isFinite(p) && p > 0);
    out.set(k.id, rangeOf(prices));
  }
  return out;
};

const priceKey = (g: { id: string; specifications: unknown; model: string | null }): PriceKey => {
  const specs = (g.specifications ?? {}) as Record<string, any>;
  return {
    id: g.id,
    profile: typeof specs.profile === 'string' ? specs.profile : null,
    model: g.model,
    storage: typeof specs.storage === 'string' ? specs.storage : null,
    replaced: hasReplacedParts(specs),
  };
};

const checksInput = (
  g: { specifications: unknown; model: string | null; condition: string | null; starting_price: number | null; has_identifier: boolean },
  duplicate: boolean,
  priceRange: PriceRange,
  lookup: boolean
): ChecksInput => {
  const specs = (g.specifications ?? {}) as Record<string, any>;
  return {
    profile: profileByKey(typeof specs.profile === 'string' ? specs.profile : null),
    specs,
    model: g.model,
    condition: g.condition,
    hasIdentifier: g.has_identifier,
    duplicate,
    lookupAvailable: lookup,
    startingPrice: g.starting_price,
    priceRange,
  };
};

/* ------------------------------------------------------------------ */
/* The queue                                                           */
/* ------------------------------------------------------------------ */

export type QueueTab = 'pending' | 'listed' | 'changes' | 'rejected' | 'all';
export const QUEUE_TABS: QueueTab[] = ['pending', 'listed', 'changes', 'rejected', 'all'];

const TAB_SQL: Record<QueueTab, string> = {
  pending: `g.status = 'pending'`,
  listed: `g.status = 'listed'`,
  changes: `g.status = 'rejected' AND NOT g.rejection_final`,
  rejected: `g.status = 'rejected' AND g.rejection_final`,
  all: 'TRUE',
};

/** Today in Lagos (midnight) as the session's wall clock, to compare with NOW()-stamped columns. */
const LAGOS_TODAY = `(date_trunc('day', NOW() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')::timestamp`;

export const queueSummary = async (now = new Date()) => {
  const [[counts], [reviews]] = await Promise.all([
    query<{
      pending: number;
      listed: number;
      changes: number;
      rejected: number;
      oldest: Date | null;
      overdue: number;
      due_soon: number;
    }>(
      // A pending listing's updated_at is when it was (last) sent for review: the 24-hour clock.
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
              count(*) FILTER (WHERE status = 'listed')::int AS listed,
              count(*) FILTER (WHERE status = 'rejected' AND NOT rejection_final)::int AS changes,
              count(*) FILTER (WHERE status = 'rejected' AND rejection_final)::int AS rejected,
              MIN(updated_at::timestamptz) FILTER (WHERE status = 'pending') AS oldest,
              count(*) FILTER (WHERE status = 'pending' AND updated_at::timestamptz < $1)::int AS overdue,
              count(*) FILTER (WHERE status = 'pending' AND updated_at::timestamptz >= $1 AND updated_at::timestamptz < $2)::int AS due_soon
       FROM gadgets`,
      [overdueBefore('listing', now), dueSoonBefore('listing', now)]
    ),
    query<{ approved_today: number; avg_seconds: string | null; timed: number }>(
      `SELECT count(*) FILTER (WHERE decision = 'approved' AND decided_at >= ${LAGOS_TODAY})::int AS approved_today,
              AVG(EXTRACT(EPOCH FROM decided_at - queued_at)) FILTER (WHERE queued_at IS NOT NULL) AS avg_seconds,
              count(*) FILTER (WHERE queued_at IS NOT NULL)::int AS timed
       FROM listing_reviews
       WHERE decided_at >= NOW()::timestamp - INTERVAL '7 days'`
    ),
  ]);
  const avg = reviews?.avg_seconds != null ? Number(reviews.avg_seconds) : null;
  return {
    counts: {
      pending: counts?.pending ?? 0,
      listed: counts?.listed ?? 0,
      changes: counts?.changes ?? 0,
      rejected: counts?.rejected ?? 0,
    },
    oldest_waiting_at: iso(counts?.oldest),
    /** Waiting listings against the 24-hour review target. */
    target: targetSummary('listing', {
      waiting: counts?.pending ?? 0,
      overdue: counts?.overdue ?? 0,
      due_soon: counts?.due_soon ?? 0,
      oldest_from: counts?.oldest ?? null,
    }),
    approved_today: reviews?.approved_today ?? 0,
    /** Average minutes from entering the queue to a decision, last 7 days (null: nothing timed yet). */
    avg_review_minutes: avg != null && Number.isFinite(avg) ? Math.max(1, Math.round(avg / 60)) : null,
    timed_reviews: reviews?.timed ?? 0,
  };
};

type QueueRow = {
  id: string;
  title: string;
  model: string | null;
  condition: string | null;
  images: string[] | null;
  specifications: unknown;
  status: string;
  rejection_final: boolean;
  change_reasons: string[];
  rejection_reason: string | null;
  starting_price: string | null;
  has_identifier: boolean;
  queued_at: Date;
  seller_id: string | null;
  seller_name: string | null;
  decision: string | null;
  decided_at: Date | null;
  reviewer_name: string | null;
  auction_id: string | null;
  auction_status: string | null;
};

export const listQueue = async (tab: QueueTab, search: string, p: Page): Promise<Paged<unknown>> => {
  const params: unknown[] = [];
  const where = [TAB_SQL[tab]];
  const term = search.trim().slice(0, 100);
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, m => `\\${m}`)}%`);
    const like = `$${params.length}`;
    const hashes = identifierSearchHashes(term);
    params.push(hashes);
    where.push(
      `(g.title ILIKE ${like} OR g.brand ILIKE ${like} OR g.model ILIKE ${like} OR u.full_name ILIKE ${like}
        OR u.business_name ILIKE ${like} OR u.email ILIKE ${like} OR sa.business_name ILIKE ${like}
        OR g.device_identifier_hash = ANY($${params.length}::text[]))`
    );
  }
  // Waiting: oldest first (the queue). Decided: newest decision first.
  const order = tab === 'pending' ? 'g.updated_at ASC, g.id' : 'COALESCE(lr.decided_at, g.updated_at) DESC, g.id';
  const joins = `
    FROM gadgets g
    LEFT JOIN users u ON u.id = g.seller_id
    LEFT JOIN seller_applications sa ON sa.user_id = g.seller_id`;
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const [rows, [{ total }]] = await Promise.all([
    query<QueueRow>(
      `SELECT g.id, g.title, g.model, g.condition, g.images, g.specifications, g.status, g.rejection_final,
              g.change_reasons, g.rejection_reason, g.auction_starting_price AS starting_price,
              (g.device_identifier_hash IS NOT NULL) AS has_identifier,
              g.updated_at::timestamptz AS queued_at, g.seller_id,
              COALESCE(NULLIF(sa.business_name, ''), NULLIF(u.business_name, ''), u.full_name) AS seller_name,
              lr.decision, lr.decided_at::timestamptz AS decided_at, ru.full_name AS reviewer_name,
              la.id AS auction_id, la.status AS auction_status
       ${joins}
       LEFT JOIN LATERAL (
         SELECT r.decision, r.decided_at, r.reviewer_id FROM listing_reviews r
         WHERE r.gadget_id = g.id ORDER BY r.decided_at DESC LIMIT 1
       ) lr ON true
       LEFT JOIN users ru ON ru.id = lr.reviewer_id
       LEFT JOIN LATERAL (
         SELECT a.id, a.status FROM auctions a WHERE a.gadget_id = g.id ORDER BY a.created_at DESC LIMIT 1
       ) la ON true
       ${whereSql}
       ORDER BY ${order}
       LIMIT ${p.limit} OFFSET ${p.skip}`,
      params
    ),
    query<{ total: number }>(`SELECT count(*)::int AS total ${joins} ${whereSql}`, params),
  ]);

  const lookup = lookupAvailable();
  const [dupes, prices] = await Promise.all([
    duplicateFlags(rows.map(r => r.id)),
    priceRangesFor(rows.map(r => priceKey(r))),
  ]);

  const items = rows.map(r => {
    const specs = (r.specifications ?? {}) as Record<string, any>;
    const profile = profileByKey(typeof specs.profile === 'string' ? specs.profile : null);
    const input = checksInput({ ...r, starting_price: num(r.starting_price) }, dupes.has(r.id), prices.get(r.id) ?? null, lookup);
    const photos: Record<string, string> = specs.photos && typeof specs.photos === 'object' ? specs.photos : {};
    return {
      id: r.id,
      title: r.title,
      image: Object.values(photos).find(Boolean) ?? r.images?.[0] ?? null,
      profile_label: profile?.label ?? null,
      status: r.status,
      rejection_final: r.rejection_final,
      change_reasons: r.change_reasons ?? [],
      rejection_reason: r.rejection_reason,
      starting_price: num(r.starting_price),
      queued_at: iso(r.queued_at),
      /** Waiting listings: when the review is due (24 hours after it was sent) and whether that's passed. */
      review: r.status === 'pending' ? reviewTiming('listing', r.queued_at) : null,
      seller: r.seller_id ? { id: r.seller_id, name: r.seller_name ?? 'Seller', seller_code: sellerCode(r.seller_id) } : null,
      last_decision: r.decision ? { decision: r.decision, decided_at: iso(r.decided_at), by: r.reviewer_name } : null,
      auction: r.auction_id ? { id: r.auction_id, status: r.auction_status } : null,
      duplicate: dupes.has(r.id),
      top_check: topCheck(automaticChecks(input)),
    };
  });
  return { items, total };
};

/* ------------------------------------------------------------------ */
/* One listing                                                         */
/* ------------------------------------------------------------------ */

/** The seller as listing review sees them: sales, hub inspections passed, how often we sent listings back. */
const sellerHistory = async (sellerId: string, gadgetId: string) => {
  const [user, sales, inspected, listings, [changes]] = await Promise.all([
    prisma.user.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        fullName: true,
        businessName: true,
        email: true,
        phoneNumber: true,
        sellerKybStatus: true,
        sellerKybReviewedAt: true,
        sellerApplication: { select: { status: true, businessName: true, decidedAt: true } },
      },
    }),
    // Sales as the seller app counts them: delivered, paid, not refunded after a case.
    prisma.order.count({
      where: { sellerId, fulfillmentStatus: 'delivered', paymentStatus: 'paid', disputes: { none: { outcome: 'refund' } } },
    }),
    prisma.order.findMany({ where: { sellerId, inspection: { not: Prisma.DbNull } }, select: { inspection: true } }),
    prisma.gadget.count({ where: { sellerId, id: { not: gadgetId } } }),
    query<{ changes: number; total: number }>(
      `SELECT count(*) FILTER (WHERE x.decision = 'changes_requested')::int AS changes, count(*)::int AS total
       FROM (
         SELECT r.decision FROM listing_reviews r JOIN gadgets g ON g.id = r.gadget_id
         WHERE g.seller_id = $1 AND r.gadget_id <> $2
         ORDER BY r.decided_at DESC LIMIT 50
       ) x`,
      [sellerId, gadgetId]
    ),
  ]);
  if (!user) return null;
  const app = user.sellerApplication;
  const kyb = app?.status ?? user.sellerKybStatus;
  const checked = inspected.filter(o => o.inspection != null);
  const passed = checked.filter(o => inspectionPassed(o.inspection)).length;
  return {
    id: user.id,
    name: app?.businessName || user.businessName || user.fullName,
    owner_name: user.fullName,
    email: user.email,
    phone_number: user.phoneNumber,
    seller_code: sellerCode(user.id),
    kyb_status: kyb,
    kyb_approved_at: kyb === 'approved' ? iso(app?.decidedAt ?? user.sellerKybReviewedAt) : null,
    other_listings: listings,
    sales,
    inspected: checked.length,
    passed_percent: checked.length ? Math.round((passed / checked.length) * 100) : null,
    /** Sent back for changes, out of their last (up to) 50 review decisions on other listings. */
    changes_asked: { count: changes?.changes ?? 0, of: changes?.total ?? 0 },
  };
};

export const getListingForReview = async (gadgetId: string) => {
  const g = await prisma.gadget.findUnique({
    where: { id: gadgetId },
    omit: { deviceIdentifier: false, deviceIdentifierHash: false },
    include: {
      category: { select: { name: true, slug: true } },
      seller: { select: { id: true, fullName: true, phoneNumber: true, email: true } },
      auctions: {
        select: { id: true, status: true, currentPrice: true },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });
  if (!g) return null;

  const specs = (g.specifications ?? {}) as Record<string, any>;
  const profile = profileByKey(typeof specs.profile === 'string' ? specs.profile : null);
  const [{ duplicate, matches }, prices, [times], reviews, seller] = await Promise.all([
    identifierMatches(g.id, g.deviceIdentifierHash, g.sellerId),
    priceRangesFor([priceKey(g)]),
    query<{ queued_at: Date; created_at: Date | null }>(
      `SELECT updated_at::timestamptz AS queued_at, created_at::timestamptz AS created_at FROM gadgets WHERE id = $1`,
      [g.id]
    ),
    query<{ decision: string; reasons: string[]; note: string | null; decided_at: Date; queued_at: Date | null; by: string | null }>(
      `SELECT r.decision, r.reasons, r.note, r.decided_at::timestamptz AS decided_at, r.queued_at::timestamptz AS queued_at,
              u.full_name AS by
       FROM listing_reviews r LEFT JOIN users u ON u.id = r.reviewer_id
       WHERE r.gadget_id = $1 ORDER BY r.decided_at DESC LIMIT 10`,
      [g.id]
    ),
    g.sellerId ? sellerHistory(g.sellerId, g.id) : Promise.resolve(null),
  ]);
  const priceRange = prices.get(g.id) ?? null;
  const input = checksInput(
    {
      specifications: specs,
      model: g.model,
      condition: g.condition,
      starting_price: num(g.auctionStartingPrice),
      has_identifier: !!g.deviceIdentifierHash || !!g.deviceIdentifier,
    },
    duplicate,
    priceRange,
    lookupAvailable()
  );
  const checks = automaticChecks(input);

  return {
    id: g.id,
    title: g.title,
    description: g.description,
    brand: g.brand,
    model: g.model,
    condition: g.condition,
    images: g.images,
    status: g.status,
    rejection_reason: g.rejectionReason,
    rejection_final: g.rejectionFinal,
    change_reasons: g.changeReasons,
    created_at: iso(times?.created_at) ?? g.createdAt?.toISOString() ?? null,
    updated_at: g.updatedAt?.toISOString() ?? null,
    /** When it entered the queue (sent, or sent again after a fix). */
    queued_at: iso(times?.queued_at),
    category_name: g.category?.name ?? null,
    category_slug: g.category?.slug ?? null,
    specifications: specs,
    /** Made with the 8-step listing flow (specifications.profile is set). */
    is_listing_flow: !!profile,
    profile: profile?.key ?? null,
    profile_label: profile?.label ?? null,
    identifier_kind: profile?.identifier ?? null,
    device_identifier: g.deviceIdentifier,
    duplicate,
    identifier_matches: matches,
    disclosures: listingDisclosures(specs),
    seller_note: typeof specs.note === 'string' ? specs.note : null,
    seller_attested_at: g.sellerAttestedAt?.toISOString() ?? null,
    auction_settings: {
      starting_price: num(g.auctionStartingPrice),
      reserve_price: num(g.auctionReservePrice),
      buy_now_price: num(g.auctionBuyNowPrice),
      bid_increment: num(g.auctionBidIncrement),
      duration_hours: g.auctionDurationHours,
      start_now: g.auctionStartNow !== false,
    },
    /** Our own paid sales of the same model, last 180 days (null: fewer than 2). */
    price_range: priceRange,
    checks,
    top_check: topCheck(checks),
    compare: compareRows(input),
    reviews: reviews.map(r => ({
      decision: r.decision,
      reasons: r.reasons ?? [],
      note: r.note,
      by: r.by,
      decided_at: iso(r.decided_at),
      waited_minutes:
        r.queued_at && r.decided_at
          ? Math.max(0, Math.round((new Date(r.decided_at).getTime() - new Date(r.queued_at).getTime()) / 60_000))
          : null,
    })),
    seller: g.seller
      ? {
          id: g.seller.id,
          full_name: g.seller.fullName,
          phone_number: g.seller.phoneNumber,
          email: g.seller.email,
          seller_code: sellerCode(g.seller.id),
        }
      : null,
    seller_history: seller,
    auction: g.auctions[0]
      ? { id: g.auctions[0].id, status: g.auctions[0].status, current_price: Number(g.auctions[0].currentPrice) }
      : null,
  };
};

/* ------------------------------------------------------------------ */
/* Decisions                                                           */
/* ------------------------------------------------------------------ */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_WAITING = 'Gadget not found or already processed';

const decide = async <T>(gadgetId: string, run: () => Promise<T>): Promise<T> => {
  if (!UUID.test(gadgetId)) throw new ReviewError('Listing not found', 404);
  try {
    return await run();
  } catch (e: any) {
    if (e?.message === NOT_WAITING) throw new ReviewError('Someone already decided on this listing. Reload to see it.', 409);
    throw e;
  }
};

/** Approve & go live: the checklist items ticked are kept with the decision. */
export const approveListing = (gadgetId: string, reviewerId: string, body: { checklist?: unknown }) =>
  decide(gadgetId, () => gadgetService.approveGadget(gadgetId, { reviewerId, checklist: cleanChecklist(body.checklist) }));

/** Request changes: at least one reason or a note. The seller reads the reasons, then the note. */
export const requestChanges = (gadgetId: string, reviewerId: string, body: { reasons?: unknown; note?: unknown }) => {
  const reasons = cleanChangeReasons(body.reasons);
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
  if (!reasons.length && note.length < 5) throw new ReviewError('Pick at least one reason, or tell the seller what to fix.');
  return decide(gadgetId, () =>
    gadgetService.rejectGadget(gadgetId, changeRequestText(reasons, note), { reviewerId, reasons, note: note || null })
  );
};

/** Reject listing: turned down for good, with the reason the seller reads. */
export const turnDown = (gadgetId: string, reviewerId: string, body: { reason?: unknown }) => {
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (reason.length < 5) throw new ReviewError('Tell the seller why, in at least 5 characters.');
  return decide(gadgetId, () => gadgetService.rejectGadget(gadgetId, reason, { reviewerId, note: reason, final: true }));
};
