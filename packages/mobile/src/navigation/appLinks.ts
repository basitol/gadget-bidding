/**
 * Links into the app: email buttons go through the API's `/open/<path>` page, which hands over to
 * `gadgetbid://<path>`. The same path can mean a different screen in the buyer and seller apps
 * (`order/<id>` is OrderDetail for a buyer, SellerOrder for a seller).
 *
 * Keep the list in step with APP_PATH in packages/backend/src/services/notification/emails/links.ts.
 * `wallet/verify` (Paystack's return page) is not here: React Navigation's linking config handles it.
 */
export type AppRoute = { name: string; params?: Record<string, unknown> };

const ID = /^[A-Za-z0-9-]{1,64}$/;

/** `gadgetbid://order/abc?x=1` → `order/abc`; null for other schemes. */
export const appLinkPath = (url: string): string | null => {
  const m = /^gadgetbid:\/\/\/?([^?#]*)/i.exec(url);
  return m ? m[1].replace(/\/+$/, '') : null;
};

/** The screen for a link path, or null when this app has nothing for it (the app just opens). */
export const routeForAppLink = (path: string, seller: boolean): AppRoute | null => {
  const [head, id, extra] = path.split('/');
  if (extra !== undefined) return null;
  const withId = id !== undefined;
  if (withId && !ID.test(id)) return null;

  if (withId) {
    switch (head) {
      case 'auction':
        return { name: 'AuctionDetail', params: { auctionId: id } };
      case 'order':
        return seller ? { name: 'SellerOrder', params: { orderId: id } } : { name: 'OrderDetail', params: { orderId: id } };
      case 'case':
        return { name: seller ? 'SellerCase' : 'Case', params: { disputeId: id } };
      case 'pay':
        return seller ? null : { name: 'Checkout', params: { orderId: id } };
      case 'second-chance':
        return seller ? null : { name: 'SecondChance', params: { orderId: id } };
      case 'report':
        return seller ? null : { name: 'ReportProblem', params: { orderId: id } };
      case 'listings':
        return seller && id === 'changes' ? { name: 'MainTabs', params: { screen: 'Listings', params: { tab: 'changes' } } } : null;
      default:
        return null;
    }
  }

  switch (head) {
    case 'bids':
      return seller ? null : { name: 'MainTabs', params: { screen: 'Bids' } };
    case 'explore':
      return seller ? null : { name: 'MainTabs', params: { screen: 'Explore' } };
    case 'payouts':
      return seller ? { name: 'MainTabs', params: { screen: 'Payouts' } } : null;
    case 'payout-account':
      return seller ? { name: 'PayoutAccount' } : null;
    case 'listings':
      return seller ? { name: 'MainTabs', params: { screen: 'Listings' } } : null;
    case 'list-gadget':
      return seller ? { name: 'CreateGadget' } : null;
    case 'application':
      return seller ? { name: 'SellerStatus' } : null;
    case 'documents':
      return seller ? { name: 'BusinessDocuments' } : null;
    case 'notifications':
      return { name: 'Notifications' };
    default:
      return null;
  }
};
