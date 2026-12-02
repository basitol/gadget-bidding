import { CONDITION_GRADES, DAMAGE_OPTIONS, SELLER_POLICY, profileByKey } from '@gadget-bidding/shared';
import prisma from '../../config/prisma';
import { Prisma } from '../../generated/prisma';
import logger from '../../utils/logger';
import * as buyerAlerts from '../notification/buyerAlerts';
import { HUB_INSPECTION_CHECKS, adminUpdateOrder, inspectionPassed, paymentMethodLabel } from '../order/order.service';
import { HubError, collectCodeOf, hubAdminSummary, inspectionFailed, markHandedBack, markRiderCollected } from '../seller/hub.service';
import { caseLabel, markReturnedToSeller } from '../buyer/case.service';
import { sellerCode } from '../buyer/sellerSummary.service';
import { REVIEW_TARGET_HOURS } from './overview.service';
import { freeUntil as storageFreeUntil, keptUntil, mayDispose, storageDay, storageStart } from '../seller/hubStorage.logic';
import { storageChargedFor } from '../seller/hubStorage.service';
import {
  STOCK_STAGE,
  atHubLabel,
  dateOnly,
  deliveryWindows,
  isOfferedWindow,
  isOffToday,
  jobNumber,
  jobStatus,
  lagosDayKey,
  lagosDaysBetween,
  normalizeShelf,
  onTime,
  COUNTER_CODE_EXAMPLES,
  parseCounterCode,
  startOfLagosDay,
  startOfLagosWeek,
  stockStage,
  windowLabel,
  windowTimes,
  type JobKind,
  type JobOrder,
  type JobStatus,
  type StockStage,
} from './hubDesk.logic';

/**
 * The hub desk (admin › Inspection hub): one order's page, the counter (check in / hand over with an
 * ID check), what's on the shelves, rider jobs and our riders. Status changes go through the same
 * paths as before (adminUpdateOrder, hub.service, case.service), so alerts, payouts and the
 * orders_record_event trigger behave exactly as they did; this file only adds who/where/when.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown) => (v == null ? 0 : Number(String(v)));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/* ---------------- Shared reads ---------------- */

type Specs = {
  profile?: string;
  identifier_masked?: string;
  battery_health?: number;
  faults?: string[];
  damage?: string[];
  attested_at?: string;
};

const gradeLabel = (condition: string | null | undefined) =>
  CONDITION_GRADES.find(g => g.key === condition)?.label ?? (condition ? condition.replace(/_/g, ' ') : '—');

/** "Shop 14, Otigba Tech Plaza", else the area. */
const shopLine = (a: { shopNumber: string | null; plaza: string | null; area: string } | null | undefined) => {
  if (!a) return null;
  const place = [a.shopNumber, a.plaza].filter(Boolean).join(', ');
  return place || a.area.split(',')[0] || null;
};

const storeOf = (s: {
  id: string;
  fullName: string;
  businessName: string | null;
  sellerApplication: { businessName: string | null; ownerName: string | null; shopNumber: string | null; plaza: string | null; area: string } | null;
} | null) =>
  s
    ? {
        id: s.id,
        name: s.sellerApplication?.businessName || s.businessName || s.fullName,
        owner_name: s.sellerApplication?.ownerName || s.fullName,
        code: sellerCode(s.id),
        shop: shopLine(s.sellerApplication),
      }
    : null;

const sellerSelect = {
  id: true,
  fullName: true,
  businessName: true,
  phoneNumber: true,
  sellerApplication: { select: { businessName: true, ownerName: true, shopNumber: true, plaza: true, area: true } },
} satisfies Prisma.UserSelect;

/** "+2348030004521" → "0803 000 4521" */
const spacedPhone = (p: string) => {
  const m = p.replace(/[^\d+]/g, '').match(/^(?:\+?234|0)([789][01]\d{8})$/);
  if (!m) return p;
  const l = `0${m[1]}`;
  return `${l.slice(0, 4)} ${l.slice(4, 7)} ${l.slice(7)}`;
};
/** "0802 ••• 1194" */
const maskedPhone = (p: string) => {
  const s = spacedPhone(p);
  return /^0\d{3} \d{3} \d{4}$/.test(s) ? `${s.slice(0, 4)} ••• ${s.slice(-4)}` : s;
};
/** Nigerian mobile → +234…; null if it isn't one. */
const e164 = (raw: string) => {
  const m = raw.replace(/[^\d+]/g, '').match(/^(?:\+?234|0)([789][01]\d{8})$/);
  return m ? `+234${m[1]}` : null;
};

const STAFF_ID_LABEL: Record<string, string> = {
  nin_slip: 'NIN slip',
  drivers_licence: "Driver's licence",
  passport: 'Passport',
  voters_card: "Voter's card",
};

export const caseReturnOf = (
  disputes: { id: string; caseNumber: number; evidence: unknown; return: { status: string; sellerReturnMethod: string | null; returnedToSellerAt: Date | null; receivedAt: Date | null; refundedAt: Date | null } | null }[]
) => {
  const d = disputes.find(x => x.return && ['received', 'refunded'].includes(x.return.status));
  if (!d?.return) return null;
  const stashed = (d.evidence as { seller_return?: { method?: string } } | null)?.seller_return?.method ?? null;
  return {
    dispute_id: d.id,
    case_number: caseLabel(d.caseNumber),
    method: d.return.sellerReturnMethod ?? stashed,
    returnedAt: d.return.returnedToSellerAt,
    atHubSince: d.return.receivedAt ?? d.return.refundedAt,
  };
};

const lastPaymentEvent = (events: { kind: string; status: string; createdAt: Date }[], status: string) => {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === 'payment' && events[i].status === status) return events[i].createdAt;
  }
  return null;
};

const lastEvent = (events: { kind: string; status: string; createdAt: Date }[], status: string) => {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === 'fulfillment' && events[i].status === status) return events[i].createdAt;
  }
  return null;
};

const readInspection = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as any).checks)
    ? (v as { checks: { key: string; label: string; passed: boolean }[]; passed: number; total: number; note: string | null; at: string; by?: { id: string; name: string | null }; photos?: unknown })
    : null;

const secondCheckPending = (o: { secondCheckAt: Date | null; inspection: unknown }) => {
  if (!o.secondCheckAt) return false;
  const i = readInspection(o.inspection);
  return !i || new Date(i.at).getTime() <= o.secondCheckAt.getTime();
};

const hasRiderBooking = (v: unknown) =>
  !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as any).slot_start === 'string';

/* ---------------- One order (Inspection hub › GB-MX60KXGQ-EBF7) ---------------- */

/** What the listing said, next to each hub check. Never the full IMEI: only the masked one buyers see. */
const listingSays = (key: string, specs: Specs, condition: string, hubChecklistAt: Date | null, attested: boolean) => {
  const damage = (specs.damage ?? []).map(d => DAMAGE_OPTIONS.find(o => o.key === d)?.label).filter(Boolean) as string[];
  const faults = (specs.faults ?? [])
    .map(f => profileByKey(specs.profile)?.faults.find(o => o.key === f)?.label)
    .filter(Boolean) as string[];
  switch (key) {
    case 'imei_match':
      return specs.identifier_masked ? `${specs.identifier_masked} (on file)` : 'Not given';
    case 'not_stolen':
      return attested ? 'Seller confirmed it’s theirs to sell' : 'Not confirmed';
    case 'account_removed':
      return hubChecklistAt ? 'Seller ticked it before drop-off' : 'Not ticked by the seller';
    case 'screen': {
      const screen = damage.filter(d => /screen|burn/i.test(d));
      return screen.length ? screen.join(', ') : gradeLabel(condition);
    }
    case 'battery':
      return typeof specs.battery_health === 'number' ? `${specs.battery_health}%` : 'Not listed';
    case 'cameras_audio':
      return faults.length ? `Not working: ${faults.join(', ')}` : 'No faults listed';
    case 'body_grade': {
      const body = damage.filter(d => !/screen|burn/i.test(d));
      return [gradeLabel(condition), ...body].join(' · ');
    }
    default:
      return '—';
  }
};

type Tone = 'info' | 'ok' | 'warn' | 'danger' | 'neutral' | 'violet';

/** The chip in the order page's header. */
const orderStage = (o: {
  paymentStatus: string | null;
  fulfillmentStatus: string | null;
  deliveryMethod: string;
  hubMethod: string | null;
  inspection: unknown;
  secondCheckAt: Date | null;
  returnedToSellerAt: Date | null;
}): { label: string; tone: Tone } => {
  const fs = o.fulfillmentStatus ?? 'pending';
  const i = readInspection(o.inspection);
  if (o.returnedToSellerAt) return { label: 'Back with the seller', tone: 'neutral' };
  if (o.paymentStatus === 'refunded') {
    return fs === 'received_by_backoffice'
      ? { label: 'At hub · going back to the seller', tone: 'violet' }
      : { label: 'Refunded', tone: 'violet' };
  }
  if (o.paymentStatus !== 'paid') return { label: 'Not paid yet', tone: 'neutral' };
  switch (fs) {
    case 'pending':
    case 'processing':
      return o.hubMethod === 'rider' ? { label: 'Rider pickup booked', tone: 'info' } : { label: 'Waiting for drop-off', tone: 'warn' };
    case 'sent_to_backoffice':
      return { label: 'On its way to the hub', tone: 'info' };
    case 'received_by_backoffice':
      if (!i || secondCheckPending(o)) return { label: o.secondCheckAt ? 'At hub · second check' : 'At hub · inspecting', tone: 'warn' };
      return i.passed < i.total ? { label: 'At hub · failed check', tone: 'danger' } : { label: 'At hub · passed', tone: 'ok' };
    case 'shipped':
      return o.deliveryMethod === 'pickup' ? { label: 'Ready for pickup', tone: 'ok' } : { label: 'Out for delivery', tone: 'info' };
    case 'delivered':
      return { label: o.deliveryMethod === 'pickup' ? 'Collected' : 'Delivered', tone: 'ok' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    default:
      return { label: 'Updated', tone: 'neutral' };
  }
};

const orderPageSelect = {
  id: true,
  orderNumber: true,
  buyerId: true,
  sellerId: true,
  totalAmount: true,
  platformFee: true,
  sellerPayout: true,
  deliveryFee: true,
  deliveryMethod: true,
  payoutStatus: true,
  payoutPaidAt: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  shippingAddress: true,
  trackingNumber: true,
  buyerConfirmedAt: true,
  inspection: true,
  hubMethod: true,
  hubChecklistAt: true,
  riderPickup: true,
  failedChoice: true,
  failedChoiceAt: true,
  secondCheckAt: true,
  returnedToSellerAt: true,
  hubShelf: true,
  createdAt: true,
  updatedAt: true,
  auction: {
    select: {
      totalBids: true,
      gadget: { select: { id: true, title: true, images: true, brand: true, model: true, condition: true, specifications: true, sellerAttestedAt: true } },
    },
  },
  buyer: { select: { id: true, fullName: true, phoneNumber: true } },
  seller: { select: { ...sellerSelect, storeStaff: { orderBy: { createdAt: 'asc' as const } } } },
  events: { select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
  disputes: {
    select: { id: true, caseNumber: true, status: true, outcome: true, evidence: true, return: true },
    orderBy: { createdAt: 'desc' as const },
  },
  riderJobs: { include: { rider: { select: { id: true, fullName: true } } } },
  hubHandovers: { orderBy: { createdAt: 'desc' as const } },
} satisfies Prisma.OrderSelect;

/** GET /admin/hub/orders/:id — everything the order page shows. Admin only (names, addresses). */
export const getHubOrder = async (orderId: string, now = new Date()) => {
  if (!UUID.test(orderId)) throw new HubError('Order not found', 404);
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: orderPageSelect });
  if (!o) throw new HubError('Order not found', 404);

  const g = o.auction?.gadget;
  const specs = (g?.specifications ?? {}) as Specs;
  const inspection = readInspection(o.inspection);
  const total = num(o.totalAmount);
  const deliveryFee = num(o.deliveryFee);
  const [methodLabel, paymentTx, charges] = await Promise.all([
    paymentMethodLabel(o.id, o.orderNumber),
    prisma.paymentTransaction.findFirst({
      where: { status: 'success', metadata: { path: ['order_id'], equals: o.id } },
      orderBy: { updatedAt: 'desc' },
      select: { gatewayReference: true, paymentGateway: true },
    }),
    prisma.sellerCharge.findMany({
      where: { OR: [{ orderId: o.id }, { dispute: { orderId: o.id } }] },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const recorders = await prisma.user.findMany({
    where: { id: { in: [...new Set(o.hubHandovers.map(h => h.recordedBy).filter(Boolean) as string[])] } },
    select: { id: true, fullName: true },
  });
  const openCase = o.disputes.find(d => ['open', 'investigating'].includes(d.status ?? ''));
  const latestCase = o.disputes[0];
  const store = storeOf(o.seller);
  const address = (o.shippingAddress ?? null) as Record<string, any> | null;
  const caseReturn = caseReturnOf(o.disputes);
  const jobOrder = toJobOrder(o, caseReturn);

  return {
    id: o.id,
    order_number: o.orderNumber,
    created_at: iso(o.createdAt),
    stage: orderStage(o),
    fulfillment_status: o.fulfillmentStatus,
    item: g
      ? {
          gadget_id: g.id,
          title: g.title,
          image: g.images?.[0] ?? null,
          images: g.images ?? [],
          condition: gradeLabel(g.condition),
        }
      : null,
    sale: {
      /** Item price: what won the auction (or buy now), without delivery. */
      item_price: total - deliveryFee,
      bids: o.auction?.totalBids ?? 0,
    },
    money: {
      buyer_paid: total,
      delivery_fee: deliveryFee,
      platform_fee: num(o.platformFee),
      seller_payout: num(o.sellerPayout),
      payout_status: o.payoutStatus,
      payout_paid_at: iso(o.payoutPaidAt),
    },
    payment: {
      status: o.paymentStatus,
      method: methodLabel,
      gateway: paymentTx?.paymentGateway ?? (methodLabel === 'Wallet' ? 'wallet' : null),
      reference: paymentTx?.gatewayReference ?? null,
      /** Paid and the seller isn't paid out: the money sits with us. */
      in_escrow: o.paymentStatus === 'paid' && o.payoutStatus !== 'paid',
      buyer_confirmed_at: iso(o.buyerConfirmedAt),
    },
    seller: store ? { ...store, phone: o.seller?.phoneNumber ?? null } : null,
    buyer: o.buyer
      ? { id: o.buyer.id, name: o.buyer.fullName, phone: o.buyer.phoneNumber, city: address?.city ?? null }
      : null,
    delivery: {
      method: o.deliveryMethod === 'pickup' ? 'pickup' : 'delivery',
      address,
      tracking_number: o.trackingNumber,
    },
    inspection: inspection
      ? {
          checks: inspection.checks,
          passed: inspection.passed,
          total: inspection.total,
          note: inspection.note,
          at: inspection.at,
          by: inspection.by?.name ?? null,
          all_passed: inspectionPassed(o.inspection),
        }
      : null,
    checklist: HUB_INSPECTION_CHECKS.map(c => ({
      key: c.key,
      label: c.label,
      listing_says: listingSays(c.key, specs, g?.condition ?? '', o.hubChecklistAt, !!(g?.sellerAttestedAt || specs.attested_at)),
    })),
    can_inspect:
      o.paymentStatus === 'paid' && o.fulfillmentStatus === 'received_by_backoffice' && !openCase,
    hub: hubAdminSummary(o),
    shelf: o.hubShelf,
    events: o.events.map(e => ({ kind: e.kind, status: e.status, at: e.createdAt.toISOString() })),
    charges: charges.map(c => ({
      id: c.id,
      reason: c.reason,
      amount: num(c.amount),
      status: c.status,
      created_at: c.createdAt.toISOString(),
      applied_at: iso(c.appliedAt),
    })),
    jobs: (['pickup', 'delivery', 'return'] as JobKind[])
      .map(kind => {
        const row = o.riderJobs.find(j => j.kind === kind) ?? null;
        const status = jobStatus(kind, jobOrder, row);
        if (!status) return null;
        const win = jobWindow(kind, o.riderPickup, row, now);
        return {
          kind,
          number: jobNumber(kind, o.orderNumber),
          status,
          rider: row?.rider ? { id: row.rider.id, name: row.rider.fullName } : null,
          window: win,
        };
      })
      .filter(Boolean),
    handovers: o.hubHandovers.map(h => ({
      id: h.id,
      kind: h.kind,
      person_role: h.personRole,
      person_name: h.personName,
      id_checked: h.idChecked,
      by: recorders.find(r => r.id === h.recordedBy)?.fullName ?? null,
      at: h.createdAt.toISOString(),
    })),
    case: (openCase ?? latestCase)
      ? {
          id: (openCase ?? latestCase)!.id,
          case_number: caseLabel((openCase ?? latestCase)!.caseNumber),
          status: (openCase ?? latestCase)!.status,
          open: !!openCase,
        }
      : null,
    staff: (o.seller?.storeStaff ?? []).map(st => ({
      id: st.id,
      name: st.fullName,
      phone: spacedPhone(st.phone),
      id_type: st.idType ? STAFF_ID_LABEL[st.idType] ?? st.idType : null,
      code: st.pickupCode,
      joined: !!st.joinedAt,
    })),
  };
};

/** PUT /admin/hub/orders/:id/shelf { shelf } — where it sits ("A-03"); empty clears it. */
export const setShelf = async (orderId: string, raw: unknown) => {
  if (!UUID.test(orderId)) throw new HubError('Order not found', 404);
  const shelf = normalizeShelf(raw);
  if (shelf === undefined) throw new HubError('Use a shelf code like A-03 (letters and numbers, up to 12).');
  const done = await prisma.order.updateMany({ where: { id: orderId }, data: { hubShelf: shelf } });
  if (!done.count) throw new HubError('Order not found', 404);
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { id: true, orderNumber: true, hubShelf: true } });
  return { id: o.id, order_number: o.orderNumber, shelf: o.hubShelf };
};

/* ---------------- The counter (Check in / out) ---------------- */

export type CounterMode = 'dropoff' | 'collection';
type CounterAction = 'check_in' | 'buyer_collect' | 'seller_collect' | 'case_return_collect';

export type CounterPerson = {
  key: string;
  role: 'owner' | 'staff' | 'buyer' | 'rider';
  ref: string | null;
  name: string;
  sub: string;
  chip: string;
  /** Their staff code (staff only): hub staff compare it with the one on their phone. */
  code: string | null;
};

const counterSelect = {
  id: true,
  orderNumber: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  deliveryMethod: true,
  hubMethod: true,
  riderPickup: true,
  inspection: true,
  failedChoice: true,
  failedChoiceAt: true,
  returnedToSellerAt: true,
  hubShelf: true,
  createdAt: true,
  auction: { select: { gadget: { select: { title: true, images: true } } } },
  buyer: { select: { id: true, fullName: true } },
  seller: { select: { ...sellerSelect, storeStaff: { orderBy: { createdAt: 'asc' as const } } } },
  events: { select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
  disputes: {
    select: { id: true, caseNumber: true, status: true, evidence: true, return: true },
    orderBy: { createdAt: 'desc' as const },
  },
  riderJobs: { include: { rider: true } },
} satisfies Prisma.OrderSelect;
type CounterOrder = Prisma.OrderGetPayload<{ select: typeof counterSelect }>;

const sellerPeople = (o: CounterOrder): CounterPerson[] => {
  const store = storeOf(o.seller);
  if (!store || !o.seller) return [];
  return [
    { key: `owner:${o.seller.id}`, role: 'owner', ref: null, name: store.owner_name, sub: store.name, chip: 'Owner', code: null },
    ...o.seller.storeStaff.map(st => ({
      key: `staff:${st.id}`,
      role: 'staff' as const,
      ref: st.id,
      name: st.fullName,
      sub: [st.idType ? STAFF_ID_LABEL[st.idType] ?? st.idType : 'ID type not given', spacedPhone(st.phone)].join(' · '),
      chip: 'Drop + collect',
      code: st.pickupCode,
    })),
  ];
};

/** What can happen at the counter for this order in this mode, or why nothing can. */
const counterMatch = (o: CounterOrder, mode: CounterMode, now: Date) => {
  const fs = o.fulfillmentStatus ?? 'pending';
  const store = storeOf(o.seller);
  const caseReturn = caseReturnOf(o.disputes);
  const failed = inspectionFailed(o.inspection);
  let action: CounterAction | null = null;
  let people: CounterPerson[] = [];
  let chip = '';
  let blocked: string | null = null;

  if (mode === 'dropoff') {
    if (o.paymentStatus === 'paid' && ['processing', 'sent_to_backoffice'].includes(fs)) {
      action = 'check_in';
      const pickup = o.riderJobs.find(j => j.kind === 'pickup');
      const riderPerson: CounterPerson[] =
        o.hubMethod === 'rider' && pickup?.rider
          ? [
              {
                key: `rider:${pickup.rider.id}`,
                role: 'rider',
                ref: pickup.rider.id,
                name: pickup.rider.fullName,
                sub: [pickup.rider.bikePlate, maskedPhone(pickup.rider.phone)].filter(Boolean).join(' · '),
                chip: 'Our rider',
                code: null,
              },
            ]
          : [];
      people = [...riderPerson, ...sellerPeople(o)];
      chip = o.hubMethod === 'rider' ? 'Rider pickup' : 'Drop-off';
    } else if (o.paymentStatus !== 'paid') {
      blocked = o.paymentStatus === 'refunded' ? 'This order was refunded.' : 'This order isn’t paid yet. Don’t accept the item.';
    } else {
      blocked = ['received_by_backoffice', 'shipped', 'delivered'].includes(fs)
        ? `Already checked in${o.hubShelf ? ` (shelf ${o.hubShelf})` : ''}.`
        : 'This order isn’t waiting for a drop-off.';
    }
  } else if (caseReturn && !caseReturn.returnedAt && caseReturn.method === 'collect') {
    action = 'case_return_collect';
    people = sellerPeople(o);
    chip = 'Seller collecting';
  } else if (o.paymentStatus === 'refunded' && fs === 'received_by_backoffice' && failed && o.failedChoice === 'collect' && !o.returnedToSellerAt) {
    action = 'seller_collect';
    people = sellerPeople(o);
    chip = 'Seller collecting';
  } else if (o.deliveryMethod === 'pickup' && o.paymentStatus === 'paid' && fs === 'shipped') {
    action = 'buyer_collect';
    people = o.buyer
      ? [{ key: `buyer:${o.buyer.id}`, role: 'buyer', ref: null, name: o.buyer.fullName, sub: 'The buyer', chip: 'Buyer', code: null }]
      : [];
    chip = 'Buyer pickup';
  } else if (o.deliveryMethod === 'pickup' && o.paymentStatus === 'paid' && fs === 'received_by_backoffice') {
    blocked = inspectionPassed(o.inspection)
      ? 'It passed the check but isn’t marked ready yet. Mark it ready for pickup on the order page first.'
      : 'It hasn’t passed the hub check yet, so it can’t leave.';
  } else if (caseReturn && !caseReturn.returnedAt && caseReturn.method === 'deliver') {
    blocked = 'The seller chose a rider to their shop for this one. Hand it to the rider from Riders & deliveries.';
  } else if (o.paymentStatus === 'refunded' && o.failedChoice === 'deliver' && !o.returnedToSellerAt) {
    blocked = 'The seller chose a rider to their shop for this one. Hand it to the rider from Riders & deliveries.';
  } else if (failed && o.paymentStatus === 'paid' && fs === 'received_by_backoffice') {
    blocked = 'The seller hasn’t chosen how to get it back yet.';
  } else {
    blocked = 'Nothing is waiting to be collected with this code.';
  }

  const paidAt = o.events.find(e => e.kind === 'payment' && e.status === 'paid')?.createdAt ?? null;
  return {
    order: {
      id: o.id,
      order_number: o.orderNumber,
      title: o.auction?.gadget?.title ?? 'Gadget',
      image: o.auction?.gadget?.images?.[0] ?? null,
      store: store?.name ?? null,
      sold_at: iso(paidAt ?? o.createdAt),
      collect_code: failed ? collectCodeOf(o.orderNumber) : null,
      shelf: o.hubShelf,
    },
    mode,
    action,
    chip,
    blocked,
    people,
    who_note:
      action === 'buyer_collect'
        ? 'Only the buyer can collect this order.'
        : action
          ? `Only these people can ${mode === 'dropoff' ? 'drop off' : 'collect'} for ${store?.name ?? 'this store'}.`
          : null,
    now: now.toISOString(),
  };
};

export type CounterMatch = ReturnType<typeof counterMatch>;

/** GET /admin/hub/counter?mode=dropoff|collection&code=GB-MX60KXGQ-EBF7 */
export const lookupCounter = async (modeRaw: unknown, codeRaw: unknown, now = new Date()) => {
  const mode: CounterMode = modeRaw === 'collection' ? 'collection' : 'dropoff';
  const code = parseCounterCode(codeRaw);
  if (!code) {
    throw new HubError(
      `That isn’t a code we use. Type the order number (like ${COUNTER_CODE_EXAMPLES.order}) or the collection code (like ${COUNTER_CODE_EXAMPLES.collect}).`
    );
  }
  if (code.kind === 'return') {
    const r = await prisma.disputeReturn.findUnique({
      where: { returnCode: code.value },
      select: { dispute: { select: { id: true, caseNumber: true } } },
    });
    if (!r) throw new HubError('No return with that code.', 404);
    throw new HubError(
      `That’s the buyer’s return for case ${caseLabel(r.dispute.caseNumber)}. Record it on the case: receiving it refunds the buyer.`,
      409,
      `CASE:${r.dispute.id}`
    );
  }
  if (code.kind === 'collect' && mode === 'dropoff') {
    throw new HubError('That’s a collection code. Switch to Collection to hand the item back.', 409);
  }
  // A collection code is the order number with "CL" in place of its prefix: match all of the
  // rest, so a short code ("CL-EBF7") can't pick up some other order that happens to end the same.
  const o =
    code.kind === 'collect'
      ? (
          await prisma.order.findMany({
            where: { orderNumber: { endsWith: `-${code.value}` } },
            select: counterSelect,
            take: 5,
          })
        ).find(r => r.orderNumber.replace(/^[A-Za-z]+-/, '') === code.value)
      : await prisma.order.findUnique({ where: { orderNumber: code.value }, select: counterSelect });
  if (!o) throw new HubError(`No order with the code ${code.kind === 'collect' ? `CL-${code.value}` : code.value}.`, 404);
  return counterMatch(o, mode, now);
};

/**
 * POST /admin/hub/counter { order_id, mode, person, id_checked, shelf? } — the item came in (checked in
 * at the hub) or left with the right person. The person must be on the order's list and all three ID
 * checks ticked. Then the same status change as before, and a record of who and who checked.
 */
export const recordHandover = async (
  adminId: string,
  body: { order_id?: unknown; mode?: unknown; person?: unknown; id_checked?: unknown; shelf?: unknown },
  now = new Date()
) => {
  const orderId = typeof body.order_id === 'string' ? body.order_id : '';
  if (!UUID.test(orderId)) throw new HubError('Find the order first.', 400);
  if (body.id_checked !== true) throw new HubError('Tick all three ID checks first.', 400);
  const mode: CounterMode = body.mode === 'collection' ? 'collection' : 'dropoff';
  const shelf = normalizeShelf(body.shelf ?? null);
  if (shelf === undefined) throw new HubError('Use a shelf code like A-03 (letters and numbers, up to 12).');

  const o = await prisma.order.findUnique({ where: { id: orderId }, select: counterSelect });
  if (!o) throw new HubError('Order not found', 404);
  const match = counterMatch(o, mode, now);
  if (!match.action) throw new HubError(match.blocked ?? 'Nothing to do for this order here.', 409);
  const person = match.people.find(p => p.key === body.person);
  if (!person) throw new HubError('Pick who’s at the counter from the list. If they’re not on it, don’t go ahead.', 400);

  switch (match.action) {
    case 'check_in':
      await adminUpdateOrder(orderId, { fulfillment_status: 'received_by_backoffice' });
      void buyerAlerts.notifyBuyerFulfillment(orderId, 'received_by_backoffice');
      await prisma.riderJob.updateMany({ where: { orderId, kind: 'pickup', doneAt: null }, data: { doneAt: now, updatedAt: now } });
      if (shelf !== null) await prisma.order.update({ where: { id: orderId }, data: { hubShelf: shelf } });
      break;
    case 'buyer_collect':
      await adminUpdateOrder(orderId, { fulfillment_status: 'delivered' });
      void buyerAlerts.notifyBuyerFulfillment(orderId, 'delivered');
      break;
    case 'seller_collect':
      await markHandedBack(orderId);
      break;
    case 'case_return_collect': {
      const r = caseReturnOf(o.disputes);
      await markReturnedToSeller(r!.dispute_id);
      break;
    }
  }

  await prisma.hubHandover.create({
    data: {
      orderId,
      kind: mode,
      personRole: person.role,
      personName: person.name,
      personRef: person.ref,
      idChecked: true,
      recordedBy: adminId,
    },
  });
  logger.info(`Hub counter: ${o.orderNumber} ${match.action} by ${person.role}`);
  return { order_id: o.id, order_number: o.orderNumber, action: match.action, person: person.name };
};

/* ---------------- Hub stock ---------------- */

const stockSelect = {
  id: true,
  orderNumber: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  deliveryMethod: true,
  inspection: true,
  secondCheckAt: true,
  failedChoice: true,
  failedChoiceAt: true,
  returnedToSellerAt: true,
  hubShelf: true,
  hubMethod: true,
  riderPickup: true,
  updatedAt: true,
  auction: { select: { gadget: { select: { title: true, images: true } } } },
  seller: { select: sellerSelect },
  // Arrivals, and when it was refunded (hub storage counts from then for some items).
  events: { where: { kind: { in: ['fulfillment', 'payment'] } }, select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
  disputes: {
    select: { id: true, caseNumber: true, status: true, evidence: true, return: true },
    orderBy: { createdAt: 'desc' as const },
  },
  riderJobs: { include: { rider: { select: { id: true, fullName: true } } } },
} satisfies Prisma.OrderSelect;
type StockRowOrder = Prisma.OrderGetPayload<{ select: typeof stockSelect }>;

const clockLabel = (d: Date) =>
  d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Lagos' }).toLowerCase();
const dayMonth = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Africa/Lagos' });

/** GET /admin/hub/stock — every item on our shelves, with where it stands and what's next. */
export const getStock = async (now = new Date()) => {
  const orders = await prisma.order.findMany({
    where: {
      OR: [
        { fulfillmentStatus: 'received_by_backoffice', returnedToSellerAt: null, paymentStatus: { in: ['paid', 'refunded'] } },
        { fulfillmentStatus: 'shipped', deliveryMethod: 'pickup', paymentStatus: 'paid' },
        { disputes: { some: { return: { is: { status: { in: ['received', 'refunded'] }, returnedToSellerAt: null } } } } },
      ],
    },
    select: stockSelect,
    orderBy: { updatedAt: 'asc' },
    take: 1000,
  });

  const built = orders
    .map(o => stockRow(o, now))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .sort((a, b) => b.days - a.days || a.order_number.localeCompare(b.order_number));
  // Storage charged so far on items waiting for their seller (the job charges ₦1,000 a day after 7 free days).
  const charged = await storageChargedFor(built.filter(r => r.storage).map(r => r.order_id));
  const rows = built.map(r =>
    r.storage
      ? {
          ...r,
          storage: {
            ...r.storage,
            fee_so_far: charged.get(r.order_id)?.amount ?? 0,
            days_charged: charged.get(r.order_id)?.days ?? 0,
          },
        }
      : r
  );

  const today = lagosDayKey(now);
  const ridersToday = rows.filter(r => r.stage === 'ready_rider' && r.window && lagosDayKey(new Date(r.window.start)) === today).length;
  const pickups = rows.filter(r => r.stage === 'ready_pickup').length;
  return {
    hub: { address: SELLER_POLICY.hubAddress },
    stats: {
      on_shelves: rows.length,
      to_inspect: rows.filter(r => r.stage === 'inspect').length,
      inspect_within_hours: REVIEW_TARGET_HOURS.hub,
      going_out_today: { riders: ridersToday, pickups },
      over_week: rows.filter(r => r.days > 7).length,
    },
    counts: {
      all: rows.length,
      inspect: rows.filter(r => r.filter === 'inspect').length,
      rider: rows.filter(r => r.filter === 'rider').length,
      pickup: rows.filter(r => r.filter === 'pickup').length,
      collect: rows.filter(r => r.filter === 'collect').length,
    },
    rows,
  };
};

const stockRow = (o: StockRowOrder, now: Date) => {
  const caseReturn = caseReturnOf(o.disputes);
  const i = readInspection(o.inspection);
  const stage = stockStage({
    paymentStatus: o.paymentStatus,
    fulfillmentStatus: o.fulfillmentStatus,
    deliveryMethod: o.deliveryMethod,
    hasInspection: !!i,
    inspectionPassed: inspectionPassed(o.inspection),
    secondCheckPending: secondCheckPending(o),
    failedChoice: o.failedChoice,
    returnedToSellerAt: o.returnedToSellerAt,
    caseReturn: caseReturn ? { method: caseReturn.method, returnedAt: caseReturn.returnedAt } : null,
  });
  if (!stage) return null;
  const since = caseReturn?.atHubSince ?? lastEvent(o.events, 'received_by_backoffice') ?? o.updatedAt ?? now;
  const days = Math.max(0, lagosDaysBetween(since, now));
  const store = storeOf(o.seller);
  const jobKind: JobKind | null = stage === 'ready_rider' ? (caseReturn || o.paymentStatus === 'refunded' ? 'return' : 'delivery') : null;
  const job = jobKind ? o.riderJobs.find(j => j.kind === jobKind) ?? null : null;
  const window = job?.windowStart && job.windowEnd ? { start: job.windowStart.toISOString(), end: job.windowEnd.toISOString(), label: windowLabel(job.windowStart, job.windowEnd, now) } : null;
  // Waiting for the seller to collect: hub storage (hubStorage.logic) counts from this.
  const waitingSince = storageStart({
    paymentStatus: o.paymentStatus,
    fulfillmentStatus: o.fulfillmentStatus,
    failedChoice: o.failedChoice,
    failedChoiceAt: o.failedChoiceAt,
    returnedToSellerAt: o.returnedToSellerAt,
    refundedAt: lastPaymentEvent(o.events, 'refunded'),
    receivedAt: lastEvent(o.events, 'received_by_backoffice'),
    caseReturn: caseReturn ? { method: caseReturn.method, atHubSince: caseReturn.atHubSince, returnedAt: caseReturn.returnedAt } : null,
  });

  let sub = store?.name ?? '';
  let next = '';
  let action: { kind: 'inspect' | 'ready_pickup' | 'hand_to_rider' | 'assign_rider' | 'collect' | 'open'; label: string; code?: string } = {
    kind: 'open',
    label: 'Open',
  };
  switch (stage as StockStage) {
    case 'inspect':
      next = secondCheckPending(o) ? 'Second check asked by the seller' : days === 0 ? `Arrived ${clockLabel(since)}` : 'Inspect today';
      action = { kind: 'inspect', label: 'Inspect' };
      break;
    case 'failed':
      sub = 'Failed inspection';
      next = 'Seller choosing: collect, rider or a second check';
      break;
    case 'ready_rider':
      if (jobKind === 'return') sub = caseReturn ? `Returned by the buyer · ${caseReturn.case_number}` : 'Failed inspection';
      next = job?.outAt
        ? `With ${job.rider?.fullName ?? 'the rider'}`
        : job?.rider
          ? `${job.rider.fullName}${window ? ` · ${windowTimes(new Date(window.start), new Date(window.end))}` : ''}`
          : jobKind === 'return'
            ? 'Needs a rider to the seller’s shop'
            : 'Needs a rider';
      action = job?.rider && !job.outAt ? { kind: 'hand_to_rider', label: 'Hand to rider' } : { kind: 'assign_rider', label: job?.outAt ? 'Open' : 'Assign rider' };
      break;
    case 'passed_pickup':
      next = 'Passed · tell the buyer it’s ready';
      action = { kind: 'ready_pickup', label: 'Ready for pickup' };
      break;
    case 'ready_pickup':
      next = `Buyer collecting with ${o.orderNumber}`;
      action = { kind: 'collect', label: 'Mark collected', code: o.orderNumber };
      break;
    case 'seller_collect': {
      const failedCheck = !caseReturn;
      sub = failedCheck ? 'Failed inspection' : `Returned by the buyer · ${caseReturn!.case_number}`;
      const until = waitingSince ? storageFreeUntil(waitingSince) : null;
      const code = failedCheck ? collectCodeOf(o.orderNumber) : o.orderNumber;
      const when = !until
        ? ''
        : waitingSince && mayDispose(waitingSince, now)
          ? ` · uncollected after ${dayMonth(keptUntil(waitingSince))}, may be disposed of`
          : until.getTime() >= now.getTime()
            ? ` · free until ${dayMonth(until)}`
            : ` · storage since ${dayMonth(new Date(until.getTime() + 1))}`;
      next = `Code ${code}${when}`;
      action = { kind: 'collect', label: 'Mark collected', code };
      break;
    }
    case 'seller_choosing':
      sub = caseReturn ? `Returned by the buyer · ${caseReturn.case_number}` : 'Failed inspection';
      next = 'Seller hasn’t chosen collect or rider yet';
      break;
  }

  return {
    order_id: o.id,
    order_number: o.orderNumber,
    title: o.auction?.gadget?.title ?? 'Gadget',
    image: o.auction?.gadget?.images?.[0] ?? null,
    store: store?.name ?? null,
    sub,
    shelf: o.hubShelf,
    stage,
    stage_label: STOCK_STAGE[stage].label,
    tone: STOCK_STAGE[stage].tone,
    filter: STOCK_STAGE[stage].filter,
    at_hub_since: since.toISOString(),
    days,
    at_hub_label: atHubLabel(days),
    next,
    window,
    job_kind: jobKind,
    action,
    /** Waiting for the seller to collect: days waiting and storage (fee so far is filled in by getStock). */
    storage: waitingSince
      ? {
          since: waitingSince.toISOString(),
          days: storageDay(waitingSince, now),
          free_until: storageFreeUntil(waitingSince).toISOString(),
          kept_until: keptUntil(waitingSince).toISOString(),
          may_dispose: mayDispose(waitingSince, now),
          fee_so_far: 0,
          days_charged: 0,
        }
      : null,
  };
};

/* ---------------- Rider jobs ---------------- */

const jobOrderSelect = {
  id: true,
  orderNumber: true,
  paymentStatus: true,
  fulfillmentStatus: true,
  deliveryMethod: true,
  hubMethod: true,
  riderPickup: true,
  inspection: true,
  failedChoice: true,
  returnedToSellerAt: true,
  shippingAddress: true,
  auction: { select: { gadget: { select: { title: true } } } },
  seller: { select: sellerSelect },
  events: { where: { kind: 'fulfillment' }, select: { kind: true, status: true, createdAt: true }, orderBy: { createdAt: 'asc' as const } },
  disputes: {
    select: { id: true, caseNumber: true, status: true, evidence: true, return: true },
    orderBy: { createdAt: 'desc' as const },
  },
  riderJobs: { include: { rider: { select: { id: true, fullName: true } } } },
} satisfies Prisma.OrderSelect;
type JobSourceOrder = Prisma.OrderGetPayload<{ select: typeof jobOrderSelect }>;

const toJobOrder = (
  o: Pick<JobSourceOrder, 'paymentStatus' | 'fulfillmentStatus' | 'deliveryMethod' | 'hubMethod' | 'riderPickup' | 'inspection' | 'failedChoice' | 'returnedToSellerAt'>,
  caseReturn: ReturnType<typeof caseReturnOf>
): JobOrder => ({
  paymentStatus: o.paymentStatus,
  fulfillmentStatus: o.fulfillmentStatus,
  deliveryMethod: o.deliveryMethod,
  hubMethod: o.hubMethod,
  hasRiderBooking: hasRiderBooking(o.riderPickup),
  inspectionPassed: inspectionPassed(o.inspection),
  inspectionFailed: inspectionFailed(o.inspection),
  failedChoice: o.failedChoice,
  returnedToSellerAt: o.returnedToSellerAt,
  caseReturn: caseReturn ? { atHub: true, method: caseReturn.method, returnedAt: caseReturn.returnedAt } : null,
});

/** A pickup keeps the slot the seller booked; deliveries and returns use the window set here. */
const jobWindow = (kind: JobKind, riderPickup: unknown, row: { windowStart: Date | null; windowEnd: Date | null } | null, now: Date) => {
  if (kind === 'pickup') {
    const r = riderPickup as { slot_start?: string; slot_end?: string } | null;
    if (!r?.slot_start || !r.slot_end) return null;
    const s = new Date(r.slot_start);
    const e = new Date(r.slot_end);
    return { start: s.toISOString(), end: e.toISOString(), label: windowLabel(s, e, now), times: windowTimes(s, e) };
  }
  if (!row?.windowStart || !row.windowEnd) return null;
  return {
    start: row.windowStart.toISOString(),
    end: row.windowEnd.toISOString(),
    label: windowLabel(row.windowStart, row.windowEnd, now),
    times: windowTimes(row.windowStart, row.windowEnd),
  };
};

const JOB_STATUS: Record<JobStatus, { label: Record<JobKind, string>; tone: Tone }> = {
  needs_rider: { label: { pickup: 'Needs a rider', delivery: 'Needs a rider', return: 'Needs a rider' }, tone: 'warn' },
  assigned: { label: { pickup: 'Rider assigned', delivery: 'Rider assigned', return: 'Rider assigned' }, tone: 'info' },
  out: { label: { pickup: 'Picked up', delivery: 'Out for delivery', return: 'On its way back' }, tone: 'info' },
  done: { label: { pickup: 'At the hub', delivery: 'Delivered', return: 'Back with the seller' }, tone: 'ok' },
};

const jobsFrom = (orders: JobSourceOrder[], now: Date) => {
  const out = [];
  for (const o of orders) {
    const caseReturn = caseReturnOf(o.disputes);
    const jo = toJobOrder(o, caseReturn);
    const store = storeOf(o.seller);
    const address = (o.shippingAddress ?? null) as Record<string, any> | null;
    const buyerArea = address?.city || address?.state || 'Buyer';
    const shop = store?.shop ?? store?.name ?? 'Seller’s shop';
    for (const kind of ['pickup', 'delivery', 'return'] as JobKind[]) {
      const row = o.riderJobs.find(j => j.kind === kind) ?? null;
      const status = jobStatus(kind, jo, row);
      if (!status) continue;
      const window = jobWindow(kind, o.riderPickup, row, now);
      const doneAt =
        status !== 'done'
          ? null
          : kind === 'pickup'
            ? lastEvent(o.events, 'sent_to_backoffice') ?? lastEvent(o.events, 'received_by_backoffice')
            : kind === 'delivery'
              ? lastEvent(o.events, 'delivered')
              : caseReturn?.returnedAt ?? o.returnedToSellerAt ?? row?.doneAt ?? null;
      out.push({
        key: `${o.id}:${kind}`,
        order_id: o.id,
        order_number: o.orderNumber,
        number: jobNumber(kind, o.orderNumber),
        kind,
        title: o.auction?.gadget?.title ?? 'Gadget',
        from: kind === 'pickup' ? shop : 'Hub',
        to: kind === 'pickup' ? 'Hub' : kind === 'delivery' ? buyerArea : shop,
        window,
        /** Deliveries and returns get their window here; a pickup keeps the seller's booked slot. */
        window_editable: kind !== 'pickup' && (status === 'needs_rider' || status === 'assigned'),
        rider: row?.rider ? { id: row.rider.id, name: row.rider.fullName } : null,
        status,
        status_label: JOB_STATUS[status].label[kind],
        tone: JOB_STATUS[status].tone,
        out_at: iso(row?.outAt ?? (kind === 'pickup' && status !== 'needs_rider' && status !== 'assigned' ? lastEvent(o.events, 'sent_to_backoffice') : null)),
        done_at: iso(doneAt),
        on_time: onTime(kind === 'pickup' ? lastEvent(o.events, 'sent_to_backoffice') : doneAt, window ? new Date(window.end) : null),
        case_number: kind === 'return' ? caseReturn?.case_number ?? null : null,
      });
    }
  }
  return out;
};

const STATUS_ORDER: Record<JobStatus, number> = { needs_rider: 0, assigned: 1, out: 2, done: 3 };

/** GET /admin/hub/deliveries — today's jobs, the week's on-time rate, our riders and the windows to offer. */
export const getDeliveries = async (now = new Date()) => {
  const week = startOfLagosWeek(now);
  const today = startOfLagosDay(now);
  const [orders, riders] = await Promise.all([
    prisma.order.findMany({
      where: {
        OR: [
          { hubMethod: 'rider', paymentStatus: 'paid', fulfillmentStatus: { in: ['processing', 'sent_to_backoffice'] } },
          { deliveryMethod: 'delivery', paymentStatus: 'paid', fulfillmentStatus: { in: ['received_by_backoffice', 'shipped'] } },
          { failedChoice: 'deliver', paymentStatus: 'refunded', fulfillmentStatus: 'received_by_backoffice', returnedToSellerAt: null },
          { failedChoice: 'deliver', returnedToSellerAt: { gte: week } },
          {
            disputes: {
              some: {
                return: {
                  is: {
                    status: { in: ['received', 'refunded'] },
                    OR: [{ returnedToSellerAt: null }, { returnedToSellerAt: { gte: week } }],
                  },
                },
              },
            },
          },
          { events: { some: { kind: 'fulfillment', status: { in: ['sent_to_backoffice', 'delivered'] }, createdAt: { gte: week } } } },
        ],
      },
      select: jobOrderSelect,
      take: 2000,
    }),
    prisma.rider.findMany({ where: { removedAt: null }, orderBy: { createdAt: 'asc' } }),
  ]);

  const all = jobsFrom(orders, now);
  const doneToday = (j: (typeof all)[number]) => !!j.done_at && new Date(j.done_at) >= today;
  const jobs = all
    .filter(j => j.status !== 'done' || doneToday(j))
    .sort(
      (a, b) =>
        (a.status === 'done' ? 1 : 0) - (b.status === 'done' ? 1 : 0) ||
        (a.window ? new Date(a.window.start).getTime() : Infinity) - (b.window ? new Date(b.window.start).getTime() : Infinity) ||
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        a.number.localeCompare(b.number)
    );
  const weekDone = all.filter(j => j.on_time !== null && j.done_at && new Date(j.done_at) >= week);

  return {
    stats: {
      jobs_today: jobs.length,
      deliveries: jobs.filter(j => j.kind === 'delivery').length,
      pickups: jobs.filter(j => j.kind === 'pickup').length,
      returns: jobs.filter(j => j.kind === 'return').length,
      need_rider: jobs.filter(j => j.status === 'needs_rider').length,
      on_time_week: { on_time: weekDone.filter(j => j.on_time).length, total: weekDone.length },
    },
    jobs,
    riders: riders.map(r => {
      const mine = jobs.filter(j => j.rider?.id === r.id);
      const off = isOffToday(r.offOn, now);
      return {
        id: r.id,
        name: r.fullName,
        phone: maskedPhone(r.phone),
        bike_plate: r.bikePlate,
        status: off ? ('off' as const) : mine.some(j => j.status === 'out') ? ('on_job' as const) : ('free' as const),
        today: mine.length,
        open_jobs: mine.filter(j => j.status !== 'done').length,
      };
    }),
    windows: deliveryWindows(now),
  };
};

const loadJobOrder = async (orderId: string) => {
  if (!UUID.test(orderId)) throw new HubError('Order not found', 404);
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: jobOrderSelect });
  if (!o) throw new HubError('Order not found', 404);
  return o;
};

const kindOf = (raw: unknown): JobKind => {
  if (raw === 'pickup' || raw === 'delivery' || raw === 'return') return raw;
  throw new HubError('That isn’t a rider job.', 404);
};

const statusFor = (o: JobSourceOrder, kind: JobKind) =>
  jobStatus(kind, toJobOrder(o, caseReturnOf(o.disputes)), o.riderJobs.find(j => j.kind === kind) ?? null);

/** PUT /admin/hub/jobs/:orderId/:kind { rider_id?, window_start? } — who rides it, and when. */
export const updateJob = async (orderIdRaw: string, kindRaw: unknown, body: { rider_id?: unknown; window_start?: unknown }, now = new Date()) => {
  const kind = kindOf(kindRaw);
  const o = await loadJobOrder(orderIdRaw);
  const status = statusFor(o, kind);
  if (status !== 'needs_rider' && status !== 'assigned') {
    throw new HubError(status ? 'This job has already left. Its rider can’t change now.' : 'This order has no such job.', 409);
  }
  const data: Prisma.RiderJobUncheckedUpdateInput = { updatedAt: now };
  if (body.rider_id !== undefined) {
    if (body.rider_id === null || body.rider_id === '') {
      data.riderId = null;
      data.assignedAt = null;
    } else {
      if (typeof body.rider_id !== 'string' || !UUID.test(body.rider_id)) throw new HubError('Pick a rider from the list.');
      const rider = await prisma.rider.findFirst({ where: { id: body.rider_id, removedAt: null } });
      if (!rider) throw new HubError('That rider isn’t on the list any more.', 404);
      if (isOffToday(rider.offOn, now)) throw new HubError(`${rider.fullName} is off today. Pick another rider.`, 409);
      data.riderId = rider.id;
      data.assignedAt = now;
    }
  }
  if (body.window_start !== undefined) {
    if (kind === 'pickup') throw new HubError('A pickup keeps the time the seller booked.', 400);
    if (body.window_start === null || body.window_start === '') {
      data.windowStart = null;
      data.windowEnd = null;
    } else {
      const start = new Date(String(body.window_start));
      const end = new Date(start.getTime() + 2 * 3_600_000);
      if (Number.isNaN(start.getTime()) || !isOfferedWindow(start, end)) throw new HubError('Pick one of the delivery windows.');
      if (end.getTime() <= now.getTime()) throw new HubError('That window has already ended. Pick a later one.');
      data.windowStart = start;
      data.windowEnd = end;
    }
  }
  await prisma.riderJob.upsert({
    where: { orderId_kind: { orderId: o.id, kind } },
    create: {
      orderId: o.id,
      kind,
      riderId: (data.riderId as string | null | undefined) ?? null,
      assignedAt: (data.assignedAt as Date | null | undefined) ?? null,
      windowStart: (data.windowStart as Date | null | undefined) ?? null,
      windowEnd: (data.windowEnd as Date | null | undefined) ?? null,
    },
    update: data,
  });
  return { order_id: o.id, order_number: o.orderNumber, number: jobNumber(kind, o.orderNumber) };
};

/**
 * POST /admin/hub/jobs/:orderId/:kind/out — it left with the rider. A pickup: the rider has it (on
 * its way to the hub). A delivery: shipped, the job number as tracking. A return: on its way back.
 */
export const jobOut = async (orderIdRaw: string, kindRaw: unknown, now = new Date()) => {
  const kind = kindOf(kindRaw);
  const o = await loadJobOrder(orderIdRaw);
  const status = statusFor(o, kind);
  const row = o.riderJobs.find(j => j.kind === kind);
  if (status !== 'assigned' || !row?.riderId) {
    throw new HubError(status === 'needs_rider' ? 'Assign a rider first.' : 'This job isn’t waiting to go out.', 409);
  }
  if (kind === 'pickup') {
    await markRiderCollected(o.id);
  } else if (kind === 'delivery') {
    await adminUpdateOrder(o.id, { fulfillment_status: 'shipped', tracking_number: jobNumber(kind, o.orderNumber) });
    void buyerAlerts.notifyBuyerFulfillment(o.id, 'shipped');
  }
  await prisma.riderJob.update({ where: { id: row.id }, data: { outAt: now, updatedAt: now } });
  return { order_id: o.id, order_number: o.orderNumber, number: jobNumber(kind, o.orderNumber) };
};

/** POST /admin/hub/jobs/:orderId/:kind/done — delivered to the buyer, or back at the seller's shop. */
export const jobDone = async (orderIdRaw: string, kindRaw: unknown, now = new Date()) => {
  const kind = kindOf(kindRaw);
  if (kind === 'pickup') throw new HubError('Check it in at the counter when the rider brings it in.', 400);
  const o = await loadJobOrder(orderIdRaw);
  const status = statusFor(o, kind);
  if (status !== 'out') throw new HubError(status === 'done' ? 'This job is already done.' : 'Hand it to the rider first.', 409);
  if (kind === 'delivery') {
    await adminUpdateOrder(o.id, { fulfillment_status: 'delivered' });
    void buyerAlerts.notifyBuyerFulfillment(o.id, 'delivered');
  } else {
    const caseReturn = caseReturnOf(o.disputes);
    if (caseReturn) await markReturnedToSeller(caseReturn.dispute_id);
    else await markHandedBack(o.id);
  }
  await prisma.riderJob.updateMany({ where: { orderId: o.id, kind }, data: { doneAt: now, updatedAt: now } });
  return { order_id: o.id, order_number: o.orderNumber, number: jobNumber(kind, o.orderNumber) };
};

/* ---------------- Riders ---------------- */

const cleanName = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');

/** POST /admin/hub/riders { full_name, phone, bike_plate? } */
export const addRider = async (body: { full_name?: unknown; phone?: unknown; bike_plate?: unknown }) => {
  const name = cleanName(body.full_name);
  if (name.length < 2 || name.length > 120) throw new HubError('Add their full name.');
  const phone = typeof body.phone === 'string' ? e164(body.phone) : null;
  if (!phone) throw new HubError('Add a Nigerian mobile number, like 0803 000 4521.');
  const plate = cleanName(body.bike_plate).toUpperCase();
  if (plate.length > 20) throw new HubError('Keep the plate number under 20 characters.');
  const taken = await prisma.rider.findFirst({ where: { phone, removedAt: null } });
  if (taken) throw new HubError(`${taken.fullName} already has that number.`, 409);
  const r = await prisma.rider.create({ data: { fullName: name, phone, bikePlate: plate || null } });
  return { id: r.id, name: r.fullName };
};

/** PATCH /admin/hub/riders/:id { off_today?: boolean, removed?: true } */
export const updateRider = async (id: string, body: { off_today?: unknown; removed?: unknown }, now = new Date()) => {
  if (!UUID.test(id)) throw new HubError('Rider not found', 404);
  const r = await prisma.rider.findFirst({ where: { id, removedAt: null } });
  if (!r) throw new HubError('Rider not found', 404);
  if (body.removed === true || body.off_today === true) {
    const { jobs } = await getDeliveries(now);
    const open = jobs.filter(j => j.rider?.id === id && j.status !== 'done');
    if (open.length) {
      throw new HubError(
        `${r.fullName} has ${open.length === 1 ? 'a job' : `${open.length} jobs`} not finished (${open.map(j => j.number).join(', ')}). Give ${open.length === 1 ? 'it' : 'them'} to another rider first.`,
        409
      );
    }
  }
  if (body.removed === true) {
    await prisma.rider.update({ where: { id }, data: { removedAt: now } });
    return { id, removed: true };
  }
  if (typeof body.off_today === 'boolean') {
    await prisma.rider.update({ where: { id }, data: { offOn: body.off_today ? dateOnly(lagosDayKey(now)) : null } });
    return { id, off_today: body.off_today };
  }
  throw new HubError('Nothing to change.');
};
