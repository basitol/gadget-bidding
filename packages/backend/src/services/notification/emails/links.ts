import config from '../../../config';

/** The landing site: serves the 3D icons, the email logo and the FAQ ("Help centre", same as its footer). */
const SITE = 'https://www.gadgetsbidding.com';

const trimEnd = (url: string) => url.replace(/\/+$/, '');

/**
 * App screens an email may open. The app's linking config routes `auction/<id>`; anything else opens
 * the app where it was. Kept to this list so the bridge page can't be pointed anywhere else.
 */
export const APP_PATH = /^(auction\/[A-Za-z0-9-]{1,64})?$/;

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
  /** Admin dashboard page (FRONTEND_URL is the dashboard). */
  admin: (path = ''): string => `${trimEnd(config.frontendUrl)}${path.startsWith('/') || !path ? path : `/${path}`}`,
};
