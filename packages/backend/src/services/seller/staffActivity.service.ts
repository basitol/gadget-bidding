import prisma from '../../config/prisma';
import { recordAuditEventSafe } from '../audit/audit.service';
import { caseLabel } from '../buyer/case.service';
import { ActivityRef, describeStaffAction, succeeded } from './staffActivity.logic';

/**
 * The owner's view of what each staff member did (Store › Store staff › a person), and why a removed
 * staff member was signed out. Both read the audit log: every change staff make for the store is
 * written there as `store_staff_action` (auth.middleware.ts), and removing someone writes
 * `store_staff_removed`.
 */

export class StaffActivityError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

/** Newest first, this many at most. */
export const ACTIVITY_LIMIT = 50;
/** Audit rows read to find them (reads aren't logged; housekeeping rows are left out). */
const ROWS_READ = 200;

type Changes = { method?: string; path?: string; status?: number };

/** "iPhone 13 · GB-MX60KXGQ-EBF7", "Case D-115 · iPhone 13", by what each line was about. */
const labelsFor = async (refs: ActivityRef[], sellerId: string) => {
  const ids = (kind: ActivityRef['kind']) => [...new Set(refs.filter(r => r.kind === kind).map(r => r.id))];
  const [auctions, gadgets, orders, cases] = await Promise.all([
    prisma.auction.findMany({
      where: { id: { in: ids('auction') }, sellerId },
      select: { id: true, gadget: { select: { title: true } } },
    }),
    prisma.gadget.findMany({ where: { id: { in: ids('gadget') }, sellerId }, select: { id: true, title: true } }),
    prisma.order.findMany({
      where: { id: { in: ids('order') }, sellerId },
      select: { id: true, orderNumber: true, auction: { select: { gadget: { select: { title: true } } } } },
    }),
    prisma.dispute.findMany({
      where: { id: { in: ids('case') }, order: { sellerId } },
      select: { id: true, caseNumber: true, order: { select: { auction: { select: { gadget: { select: { title: true } } } } } } },
    }),
  ]);
  const out = new Map<string, string>();
  for (const a of auctions) if (a.gadget?.title) out.set(`auction:${a.id}`, a.gadget.title);
  for (const g of gadgets) out.set(`gadget:${g.id}`, g.title);
  for (const o of orders) {
    out.set(`order:${o.id}`, [o.auction?.gadget?.title, o.orderNumber].filter(Boolean).join(' · '));
  }
  for (const d of cases) {
    out.set(`case:${d.id}`, [`Case ${caseLabel(d.caseNumber)}`, d.order?.auction?.gadget?.title].filter(Boolean).join(' · '));
  }
  return out;
};

/**
 * GET /seller/store/staff/:id/activity (owner only): the staff member's recent changes for this
 * store, newest first — what they did, to which item, and when. Only changes that went through.
 */
export const staffActivity = async (sellerId: string, staffId: string) => {
  const person = await prisma.storeStaff.findFirst({
    where: { id: staffId, sellerId },
    select: { id: true, fullName: true, userId: true, joinedAt: true },
  });
  if (!person) throw new StaffActivityError('That person is no longer on your list.', 404);
  const staff = { id: person.id, full_name: person.fullName, joined_at: person.joinedAt?.toISOString() ?? null };
  // Invited but never signed in: nothing they could have done yet.
  if (!person.userId) return { staff, items: [], limit: ACTIVITY_LIMIT };

  const rows = await prisma.auditLog.findMany({
    where: { userId: person.userId, action: 'store_staff_action', resourceType: 'store', resourceId: sellerId },
    orderBy: { createdAt: 'desc' },
    take: ROWS_READ,
    select: { id: true, changes: true, createdAt: true },
  });
  const lines = rows
    .map(r => {
      const c = (r.changes ?? {}) as Changes;
      if (!succeeded(c.status) || !c.method || !c.path) return null;
      const described = describeStaffAction(c.method, c.path);
      return described ? { id: r.id, at: r.createdAt ?? new Date(0), ...described } : null;
    })
    .filter((l): l is NonNullable<typeof l> => !!l)
    .slice(0, ACTIVITY_LIMIT);

  const labels = await labelsFor(
    lines.flatMap(l => (l.ref ? [l.ref] : [])),
    sellerId
  );
  return {
    staff,
    items: lines.map(l => ({
      id: l.id,
      what: l.what,
      /** What it was done to, when we can still name it. */
      item: l.ref ? labels.get(`${l.ref.kind}:${l.ref.id}`) ?? null : null,
      at: l.at.toISOString(),
    })),
    limit: ACTIVITY_LIMIT,
  };
};

/**
 * Removing someone: kept in the audit log under the owner, filed under the staff account, so their
 * app can say which store took them off (the store_staff row is gone by then).
 */
export const recordStaffRemoved = (
  sellerId: string,
  person: { id: string; userId: string | null; fullName: string },
  storeName: string
) =>
  recordAuditEventSafe({
    userId: sellerId,
    action: 'store_staff_removed',
    resourceType: 'store_staff',
    resourceId: person.userId ?? person.id,
    changes: { store_id: sellerId, store_name: storeName, staff_id: person.id, staff_name: person.fullName },
  });

/** "You were removed from TechSwap Lagos. Ask the owner if this is a mistake." (null if we can't tell which store). */
export const removedFromStoreMessage = async (staffUserId: string): Promise<string | null> => {
  const row = await prisma.auditLog.findFirst({
    where: { action: 'store_staff_removed', resourceType: 'store_staff', resourceId: staffUserId },
    orderBy: { createdAt: 'desc' },
    select: { changes: true },
  });
  const store = String((row?.changes as { store_name?: unknown } | null)?.store_name ?? '').trim();
  return store ? `You were removed from ${store}. Ask the owner if this is a mistake.` : null;
};
