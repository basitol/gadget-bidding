/**
 * What a store staff member did, in the owner's words (Store › Store staff › a person › Recent
 * activity). Every change staff make for the store is audited as `store_staff_action` with its
 * method and path (auth.middleware.ts); this turns those into "Ended a listing" + which listing.
 * Pure, so it's unit-tested (staffActivity.logic.test.ts).
 */

export type ActivityRef = { kind: 'auction' | 'gadget' | 'order' | 'case'; id: string };
export type DescribedAction = { what: string; ref: ActivityRef | null };

const API_PREFIX = /^\/api\/v\d+(?=\/|$)/;
const ID = '([^/]+)';

type Rule = {
  method: string;
  test: RegExp;
  what: string;
  /** Which part of the path names the thing it was done to. */
  ref?: ActivityRef['kind'];
};

/** First match wins. Paths are after /api/v<n>. */
const RULES: Rule[] = [
  /* Listings */
  { method: 'POST', test: /^\/gadgets$/, what: 'Sent a new listing for review' },
  { method: 'PUT', test: new RegExp(`^/gadgets/${ID}$`), what: 'Edited a listing', ref: 'gadget' },
  { method: 'DELETE', test: new RegExp(`^/gadgets/${ID}$`), what: 'Deleted a listing', ref: 'gadget' },
  { method: 'POST', test: /^\/auctions$/, what: 'Put a listing up for auction' },
  { method: 'PUT', test: new RegExp(`^/auctions/${ID}$`), what: 'Changed an auction', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/auctions/${ID}/cancel$`), what: 'Cancelled an auction', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/auctions/${ID}/relist$`), what: 'Relisted an item', ref: 'auction' },
  { method: 'PATCH', test: new RegExp(`^/seller/manage/${ID}$`), what: 'Changed a listing’s price or length', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/seller/manage/${ID}/end$`), what: 'Ended a listing', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/seller/manage/${ID}/end-early$`), what: 'Ended a listing early', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/seller/manage/${ID}/bidder-note$`), what: 'Added a note for bidders', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/seller/manage/${ID}/photos$`), what: 'Added photos to a listing', ref: 'auction' },
  { method: 'DELETE', test: new RegExp(`^/seller/manage/${ID}/photos$`), what: 'Removed a photo waiting for review', ref: 'auction' },
  { method: 'POST', test: new RegExp(`^/seller/manage/${ID}/relist$`), what: 'Relisted an item', ref: 'auction' },
  { method: 'POST', test: /^\/seller\/listing-pause\/review$/, what: 'Asked us to review the listing pause' },

  /* Orders and the hub */
  { method: 'POST', test: new RegExp(`^/seller/hub/orders/${ID}/dropoff$`), what: 'Chose to drop an order at the hub', ref: 'order' },
  { method: 'POST', test: new RegExp(`^/seller/hub/orders/${ID}/rider$`), what: 'Booked a rider to take an order to the hub', ref: 'order' },
  {
    method: 'POST',
    test: new RegExp(`^/seller/hub/orders/${ID}/failed-choice$`),
    what: 'Chose what happens to an item that failed the hub check',
    ref: 'order',
  },
  { method: 'PUT', test: new RegExp(`^/orders/${ID}/fulfillment$`), what: 'Updated an order', ref: 'order' },

  /* The store */
  { method: 'PUT', test: /^\/seller\/store\/details$/, what: 'Changed the store details' },
  { method: 'PUT', test: new RegExp(`^/seller/store/reviews/${ID}/reply$`), what: 'Replied to a review' },

  /* Cases */
  { method: 'POST', test: new RegExp(`^/cases/${ID}/messages$`), what: 'Sent a message on a case', ref: 'case' },
  { method: 'POST', test: new RegExp(`^/cases/${ID}/seller-reply$`), what: 'Gave the store’s side of a case', ref: 'case' },
  { method: 'POST', test: new RegExp(`^/cases/${ID}/seller-files$`), what: 'Added files to a case', ref: 'case' },
  { method: 'DELETE', test: new RegExp(`^/cases/${ID}/seller-files$`), what: 'Removed a file from a case', ref: 'case' },
  { method: 'POST', test: new RegExp(`^/cases/${ID}/seller-second-review$`), what: 'Asked for a second review of a case', ref: 'case' },
  { method: 'POST', test: new RegExp(`^/cases/${ID}/seller-return$`), what: 'Chose how a returned item comes back', ref: 'case' },
];

/** Steps of something bigger, or housekeeping: not worth a line in the owner's list. */
const QUIET: RegExp[] = [
  /^\/gadgets\/(upload-images|device-check)$/,
  /^\/notifications(\/|$)/,
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Ended a listing" (+ the auction it was), or null when it isn't worth showing. Anything staff can
 * change that isn't listed here still shows, as "Made a change for the store".
 */
export const describeStaffAction = (method: string, originalPath: string): DescribedAction | null => {
  const path = originalPath.split('?')[0].replace(/\/+$/, '');
  const rest = path.replace(API_PREFIX, '') || '/';
  const verb = method.toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(verb)) return null;
  if (QUIET.some(q => q.test(rest))) return null;
  for (const rule of RULES) {
    if (rule.method !== verb) continue;
    const m = rest.match(rule.test);
    if (!m) continue;
    const id = rule.ref ? m[1] : undefined;
    return { what: rule.what, ref: rule.ref && id && UUID.test(id) ? { kind: rule.ref, id } : null };
  }
  return { what: 'Made a change for the store', ref: null };
};

/** Only changes that went through (a refused or failed request changed nothing). */
export const succeeded = (status: unknown) => {
  const n = Number(status);
  return Number.isFinite(n) && n >= 200 && n < 400;
};
