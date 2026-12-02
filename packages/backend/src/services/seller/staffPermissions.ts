/**
 * What a store staff account may do (owner's rule, 2026-12-02): run the store, but not its money,
 * its sign-in security, closing it, or its team.
 *
 * Every request a staff account makes is one of:
 *   'store' — runs as the store: authenticate() puts the owner's seller account on req.user and the
 *             staff member on req.staff, so seller routes and services work unchanged and the
 *             audit log still says which staff member did it.
 *   'self'  — runs as the staff account itself: its own sign-in, push token, app config, hub pass
 *             and support chat.
 *   'owner' — refused: only the store owner can do this (money, 2-step/email/password, close the
 *             store, the team, business documents).
 *   'none'  — refused: not something a store does (bidding, buying, the buyer's side of a case).
 *
 * First match wins. A path that isn't listed is 'none', so a new route stays closed to staff until
 * someone maps it here (same rule as services/admin/permissions.ts).
 */

export type StaffAccess = 'store' | 'self' | 'owner' | 'none';

type Rule = { test: RegExp; access: StaffAccess; methods?: readonly string[] };

const READ = ['GET', 'HEAD'] as const;
const ID = '[^/]+';

/** Paths after /api/v<n>. */
const RULES: Rule[] = [
  /* ---- The staff account itself ---- */
  { test: /^\/staff(\/|$)/, access: 'self' },
  { test: /^\/auth\/(me|logout)$/, access: 'self' },
  { test: /^\/app-config(\/|$)/, access: 'self' },
  { test: /^\/notifications\/(push-token|push-test)$/, access: 'self' },
  // Their own chat with our team: the owner's thread (which may be about payouts) stays the owner's.
  { test: /^\/support(\/|$)/, access: 'self' },
  { test: /^\/me\/help-feedback$/, access: 'self' },

  /* ---- Owner only: money ---- */
  { test: /^\/wallet(\/|$)/, access: 'owner' },
  { test: /^\/seller\/(payout-account|payouts)(\/|$)/, access: 'owner' },
  // Earnings totals (Sales insights, the old dashboard).
  { test: /^\/seller\/(insights|dashboard)(\/|$)/, access: 'owner' },
  { test: /^\/seller\/store\/insights$/, access: 'owner' },
  // Accepting a return gives the sale's money back to the buyer.
  { test: new RegExp(`^/cases/${ID}/accept-refund$`), access: 'owner' },

  /* ---- Owner only: sign-in security and the account ---- */
  { test: /^\/auth\/(2fa|reauth)(\/|$)/, access: 'owner' },
  { test: /^\/me\/(contact|account|profile|privacy|data-request|social-accounts)(\/|$)/, access: 'owner' },
  // The store's alert switches (Store › Notifications).
  { test: /^\/notifications\/preferences$/, access: 'owner' },

  /* ---- Owner only: the store itself ---- */
  { test: /^\/seller\/close(\/|$)/, access: 'owner' },
  // The team, and what each staff member did (/seller/store/staff/:id/activity).
  { test: /^\/seller\/store\/staff(\/|$)/, access: 'owner' },
  // Business documents and the seller application (the owner's KYB).
  { test: /^\/seller\/application(\/|$)/, access: 'owner' },

  /* ---- The store: listings ---- */
  { test: /^\/seller\/(home|listings|notifications|dropoff-codes|kyb)(\/|$)/, access: 'store' },
  { test: /^\/seller\/(manage|listing-pause)(\/|$)/, access: 'store' },
  // Reporting a listing is a buyer's tool; everything else under /gadgets is the seller's listings.
  { test: /^\/gadgets(\/|$)/, access: 'store' },
  { test: new RegExp(`^/auctions/${ID}/report$`), access: 'none' },
  { test: /^\/auctions(\/|$)/, access: 'store' },

  /* ---- The store: orders and the hub ---- */
  { test: /^\/seller\/(orders|hub)(\/|$)/, access: 'store' },
  { test: /^\/orders\/my-purchases$/, access: 'none' },
  { test: /^\/orders\/(my-sales|stats)$/, access: 'store', methods: READ },
  { test: new RegExp(`^/orders/number/${ID}$`), access: 'store', methods: READ },
  { test: new RegExp(`^/orders/${ID}/fulfillment$`), access: 'store', methods: ['PUT'] },
  { test: new RegExp(`^/orders/${ID}$`), access: 'store', methods: READ },

  /* ---- The store: details, hours, reviews ---- */
  { test: /^\/seller\/store$/, access: 'store', methods: READ },
  { test: /^\/seller\/store\/(details|reviews)(\/|$)/, access: 'store' },

  /* ---- The store: cases (the seller's side only) ---- */
  { test: new RegExp(`^/cases/${ID}$`), access: 'store', methods: READ },
  {
    test: new RegExp(`^/cases/${ID}/(messages|seller-reply|seller-files|seller-second-review|seller-return)$`),
    access: 'store',
  },

  /* ---- The store's notifications (money ones are left out for staff) ---- */
  { test: /^\/notifications\/(unread-count|read-all)$/, access: 'store' },
  { test: new RegExp(`^/notifications/${ID}/read$`), access: 'store', methods: ['PUT'] },
  { test: new RegExp(`^/notifications/${ID}$`), access: 'store', methods: ['DELETE'] },
];

const API_PREFIX = /^\/api\/v\d+(?=\/|$)/;

/** What a staff account's request is: run as the store, as the staff account, or refused. */
export const staffAccessFor = (method: string, originalUrl: string): StaffAccess => {
  const path = originalUrl.split('?')[0].replace(/\/+$/, '');
  if (!API_PREFIX.test(path)) return 'none';
  const rest = path.replace(API_PREFIX, '') || '/';
  const verb = method.toUpperCase();
  const rule = RULES.find(r => r.test.test(rest) && (!r.methods || r.methods.includes(verb)));
  return rule?.access ?? 'none';
};

export type StaffDenial = { status: 403; code: 'OWNER_ONLY' | 'NOT_FOR_STAFF'; error: string };

export const OWNER_ONLY_MESSAGE = 'Only the store owner can do this.';

/** Why a staff account can't make this request, or null when it can. */
export const staffDenialFor = (access: StaffAccess): StaffDenial | null => {
  if (access === 'owner') return { status: 403, code: 'OWNER_ONLY', error: OWNER_ONLY_MESSAGE };
  if (access === 'none') {
    return { status: 403, code: 'NOT_FOR_STAFF', error: 'Store staff accounts can’t do this.' };
  }
  return null;
};

/** Who did it, when a staff account acts for the store (set on req.staff by authenticate()). */
export type StaffActor = {
  /** The staff member's own account. */
  user_id: string;
  /** Their store_staff row. */
  staff_id: string;
  full_name: string;
  /** The store owner's seller account the request runs as. */
  store_id: string;
};
