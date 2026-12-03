import config from '../../../config';

/** The landing site: serves the 3D icons, the email logo and the FAQ ("Help centre", same as its footer). */
const SITE = 'https://www.gadgetsbidding.com';

const trimEnd = (url: string) => url.replace(/\/+$/, '');

/**
 * App screens an email may open (the app maps them in packages/mobile/src/navigation/appLinks.ts; keep
 * the two lists in step). `order/<id>` and `case/<id>` open the buyer or seller screen depending on
 * which app is signed in. Kept to this list so the bridge page can't be pointed anywhere else.
 */
export const APP_PATH =
  /^(?:(?:auction|order|case|pay|second-chance|report)\/[A-Za-z0-9-]{1,64}|listings\/changes|bids|explore|payouts|payout-account|listings|list-gadget|application|documents|notifications)?$/;

const withId = (prefix: string, id: string | null | undefined) => (id ? links.app(`${prefix}/${id}`) : links.app());

export const links = {
  assets: SITE,
  help: `${SITE}/#faq`,
  /**
   * A button that opens the app. Email clients (Gmail above all) drop `gadgetbid://` links, so the
   * button goes to an https page on our API (`GET /open/<path>`), which hands over to the app.
   */
  app: (path = ''): string => {
    const clean = APP_PATH.test(path) ? path : '';
    return `${trimEnd(config.backendUrl)}/open${clean ? `/${clean}` : ''}`;
  },
  auction: (auctionId: string): string => links.app(`auction/${auctionId}`),
  /** Buyer: the order page. Seller: the sale page. Without an id, the app just opens. */
  order: (orderId?: string | null): string => withId('order', orderId),
  /** Buyer checkout for a won or bought order. */
  pay: (orderId?: string | null): string => withId('pay', orderId),
  secondChance: (orderId?: string | null): string => withId('second-chance', orderId),
  /** Buyer: report a problem with a delivered order. */
  report: (orderId?: string | null): string => withId('report', orderId),
  /** Buyer: the case. Seller: their side of the case. */
  case: (disputeId?: string | null): string => withId('case', disputeId),
  /** Admin dashboard page (FRONTEND_URL is the dashboard). */
  admin: (path = ''): string => `${trimEnd(config.frontendUrl)}${path.startsWith('/') || !path ? path : `/${path}`}`,
};
