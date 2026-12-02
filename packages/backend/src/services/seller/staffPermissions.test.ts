/**
 * What store staff may do (services/seller/staffPermissions.ts): run the store's listings, orders,
 * hub, details and cases; never its money, sign-in security, team, or closing it.
 */
import { OWNER_ONLY_MESSAGE, staffAccessFor, staffDenialFor } from './staffPermissions';

const api = '/api/v1';
const id = '8b0f7f0e-1c1d-4c55-9d8e-1f2a3b4c5d6e';

const access = (method: string, path: string) => staffAccessFor(method, `${api}${path}`);

describe('listings: staff act for the store', () => {
  it.each([
    ['GET', '/seller/home'],
    ['GET', '/seller/listings?tab=live'],
    ['GET', '/gadgets/listing-config'],
    ['GET', '/gadgets/models?q=iphone'],
    ['GET', '/gadgets/price-hint'],
    ['GET', '/gadgets/my-listings'],
    ['GET', `/gadgets/${id}`],
    ['POST', '/gadgets'],
    ['POST', '/gadgets/upload-images'],
    ['POST', '/gadgets/device-check'],
    ['PUT', `/gadgets/${id}`],
    ['DELETE', `/gadgets/${id}`],
    ['POST', '/auctions'],
    ['PUT', `/auctions/${id}`],
    ['POST', `/auctions/${id}/cancel`],
    ['POST', `/auctions/${id}/relist`],
    ['GET', '/auctions/my-auctions'],
    ['GET', `/seller/manage/${id}`],
    ['PATCH', `/seller/manage/${id}`],
    ['POST', `/seller/manage/${id}/end`],
    ['POST', `/seller/manage/${id}/end-early`],
    ['POST', `/seller/manage/${id}/bidder-note`],
    ['POST', `/seller/manage/${id}/photos`],
    ['DELETE', `/seller/manage/${id}/photos`],
    ['GET', `/seller/manage/${id}/relist`],
    ['POST', `/seller/manage/${id}/relist`],
    ['GET', '/seller/listing-pause'],
    ['POST', '/seller/listing-pause/review'],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('store');
  });
});

describe('orders, the hub, store details and cases: staff act for the store', () => {
  it.each([
    ['GET', '/seller/orders?tab=todo'],
    ['GET', `/seller/orders/${id}`],
    ['GET', '/seller/dropoff-codes'],
    ['GET', `/seller/hub/orders/${id}`],
    ['GET', `/seller/hub/orders/${id}/rider-options`],
    ['POST', `/seller/hub/orders/${id}/dropoff`],
    ['POST', `/seller/hub/orders/${id}/rider`],
    ['POST', `/seller/hub/orders/${id}/failed-choice`],
    ['GET', '/orders/my-sales'],
    ['GET', `/orders/${id}`],
    ['GET', '/orders/number/GB-MX60KXGQ-EBF7'],
    ['PUT', `/orders/${id}/fulfillment`],
    ['GET', '/seller/store'],
    ['GET', '/seller/store/details'],
    ['PUT', '/seller/store/details'],
    ['GET', '/seller/store/reviews'],
    ['PUT', `/seller/store/reviews/${id}/reply`],
    ['GET', `/cases/${id}`],
    ['POST', `/cases/${id}/messages`],
    ['POST', `/cases/${id}/seller-reply`],
    ['POST', `/cases/${id}/seller-files`],
    ['DELETE', `/cases/${id}/seller-files`],
    ['POST', `/cases/${id}/seller-second-review`],
    ['POST', `/cases/${id}/seller-return`],
    ['GET', '/seller/notifications?filter=all'],
    ['GET', '/notifications/unread-count'],
    ['PUT', '/notifications/read-all'],
    ['PUT', `/notifications/${id}/read`],
    ['DELETE', `/notifications/${id}`],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('store');
  });
});

describe('money: only the store owner', () => {
  it.each([
    ['GET', '/seller/payout-account'],
    ['GET', '/seller/payout-account/check?bank_code=001&account_number=0000000000'],
    ['PUT', '/seller/payout-account'],
    ['GET', '/seller/payouts'],
    ['GET', `/seller/payouts/${id}`],
    ['POST', `/seller/payouts/${id}/statement`],
    ['GET', '/wallet'],
    ['GET', '/wallet/balance'],
    ['GET', '/wallet/transactions'],
    ['POST', '/wallet/withdraw'],
    ['POST', '/wallet/fund'],
    ['GET', '/wallet/resolve-account'],
    ['GET', '/seller/insights?period=30d'],
    ['GET', '/seller/store/insights'],
    ['GET', '/seller/dashboard'],
    ['POST', `/cases/${id}/accept-refund`],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('owner');
    expect(staffDenialFor(access(method, path))).toEqual({ status: 403, code: 'OWNER_ONLY', error: OWNER_ONLY_MESSAGE });
  });
});

describe('2-step, email, password, the team and closing the store: only the store owner', () => {
  it.each([
    ['GET', '/auth/2fa'],
    ['PUT', '/auth/2fa'],
    ['POST', '/auth/2fa/setup'],
    ['POST', '/auth/2fa/confirm'],
    ['GET', '/auth/reauth'],
    ['POST', '/auth/reauth'],
    ['POST', '/me/contact/start'],
    ['POST', '/me/contact/verify'],
    ['DELETE', '/me/account'],
    ['GET', '/me/profile'],
    ['PUT', '/me/profile'],
    ['GET', '/seller/close'],
    ['POST', '/seller/close'],
    ['GET', '/seller/store/staff'],
    ['POST', '/seller/store/staff'],
    ['POST', `/seller/store/staff/${id}/invite`],
    ['DELETE', `/seller/store/staff/${id}`],
    // What each staff member did: the owner's view of the team.
    ['GET', `/seller/store/staff/${id}/activity`],
    ['GET', '/seller/application'],
    ['POST', '/seller/application/documents/cac'],
    ['GET', '/notifications/preferences'],
    ['PUT', '/notifications/preferences'],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('owner');
  });
});

describe('not for stores at all: refused', () => {
  it.each([
    ['POST', '/bids'],
    ['POST', `/bids/buy-now/${id}`],
    ['GET', '/bids/my-bids'],
    ['GET', '/me/watchlist'],
    ['PUT', `/me/auto-bids/${id}`],
    ['POST', '/me/cards/add'],
    ['GET', '/orders/my-purchases'],
    ['POST', `/orders/${id}/payment/initialize`],
    ['POST', `/orders/${id}/confirm-delivery`],
    ['POST', `/orders/${id}/disputes`],
    ['PUT', `/orders/${id}/shipping-address`],
    ['POST', `/auctions/${id}/report`],
    ['POST', `/cases/${id}/return`],
    ['POST', `/cases/${id}/second-review`],
    ['GET', '/notifications'],
    ['GET', '/admin/overview'],
    ['POST', '/me/uploads'],
    ['PUT', `/stores/${id}/follow`],
    // Unmapped routes stay closed until someone maps them.
    ['GET', '/seller/something-new'],
    ['GET', '/not-api'],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('none');
    expect(staffDenialFor('none')?.code).toBe('NOT_FOR_STAFF');
  });
});

describe('the staff account itself', () => {
  it.each([
    ['GET', '/staff/home'],
    ['POST', `/staff/orders/${id}/dropped-off`],
    ['GET', '/auth/me'],
    ['GET', '/app-config'],
    ['POST', '/notifications/push-token'],
    ['DELETE', '/notifications/push-token'],
    ['GET', '/support/thread'],
    ['POST', '/support/contact'],
    ['POST', '/me/help-feedback'],
  ])('%s %s', (method, path) => {
    expect(access(method, path)).toBe('self');
    expect(staffDenialFor('self')).toBeNull();
  });
});

describe('path handling', () => {
  it('ignores query strings, trailing slashes and the API version', () => {
    expect(staffAccessFor('GET', `/api/v2/seller/payouts/?page=2`)).toBe('owner');
    expect(staffAccessFor('get', `${api}/seller/home/`)).toBe('store');
  });

  it('a read-only rule refuses other methods', () => {
    expect(access('POST', '/seller/store')).toBe('none');
    expect(access('DELETE', `/orders/${id}`)).toBe('none');
    expect(access('POST', `/cases/${id}`)).toBe('none');
  });

  it('a lookalike path is not let through', () => {
    expect(access('GET', '/seller/payouts-summary')).toBe('none');
    expect(access('GET', '/seller/homepage')).toBe('none');
    expect(access('POST', `/cases/${id}/accept-refund/extra`)).toBe('none');
  });
});
