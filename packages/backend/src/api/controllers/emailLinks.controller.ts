/**
 * Pages that email links land on (not under /api: they're opened in a browser).
 * - GET /open/<path>: hands an email button over to the app (email clients drop gadgetbid:// links).
 * - GET|POST /email/unsubscribe?u=&t=: "Unsubscribe from bid alerts" (POST is also the one-click
 *   List-Unsubscribe that mail apps send).
 * No scripts (the deployed CSP blocks inline ones); styles inline, light, per the design guide.
 */
import { Request, Response } from 'express';
import config from '../../config';
import logger from '../../utils/logger';
import { APP_PATH } from '../../services/notification/emails/links';
import { escapeHtml } from '../../services/notification/emails/layout';
import { verifyUnsubscribe } from '../../services/notification/emails/unsubscribe';
import { updatePreferences } from '../../services/notification/notification.service';

const page = (title: string, body: string, head = '') => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Gadgets Bidding</title>
${head}
<style>
  body { margin:0; padding:48px 20px; background:#F6F7FA; color:#1C1F2A; font-family:Satoshi,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; }
  .card { max-width:440px; margin:0 auto; background:#FFFFFF; border:1px solid #EDEFF4; border-radius:18px; padding:32px; }
  .brand { font-size:16px; font-weight:500; margin:0 0 24px; }
  h1 { font-size:26px; line-height:32px; font-weight:500; letter-spacing:-0.5px; margin:0 0 12px; }
  p { font-size:16px; line-height:24px; margin:0 0 20px; }
  .small { font-size:13px; line-height:20px; color:#5C6273; margin:0; }
  .btn { display:inline-block; min-height:52px; box-sizing:border-box; padding:16px 24px; border:0; border-radius:14px; background:#4F7BFF; color:#FFFFFF; font:inherit; font-size:16px; font-weight:500; text-decoration:none; cursor:pointer; }
  .btn:focus-visible { outline:2px solid #4F7BFF; outline-offset:2px; }
</style>
</head>
<body><main class="card"><p class="brand">Gadgets Bidding</p>${body}</main></body>
</html>`;

const send = (res: Response, status: number, html: string) => {
  res.set('Cache-Control', 'no-store');
  res.status(status).type('html').send(html);
};

/** GET /open, /open/auction/<id>: open the app there (only paths the app knows; anything else opens the app). */
export const openInApp = (req: Request, res: Response) => {
  const raw = typeof req.params[0] === 'string' ? req.params[0] : '';
  const path = APP_PATH.test(raw) ? raw : '';
  const deepLink = `${config.mobileAppUrl}${path}`;
  send(
    res,
    200,
    page(
      'Open the app',
      `<h1>Open Gadgets Bidding</h1>
<p>We're opening the app for you. If nothing happens, tap the button.</p>
<p><a class="btn" href="${escapeHtml(deepLink)}">Open the app</a></p>
<p class="small">Don't have it yet? Get Gadgets Bidding from the App Store or Google Play, then tap the button in the email again.</p>`,
      `<meta http-equiv="refresh" content="0;url=${escapeHtml(deepLink)}">`
    )
  );
};

const unsubscribeAction = (req: Request) =>
  `/email/unsubscribe?u=${encodeURIComponent(String(req.query.u ?? ''))}&t=${encodeURIComponent(String(req.query.t ?? ''))}`;

const badLink = () =>
  page(
    "This link doesn't work",
    `<h1>This link doesn't work</h1>
<p>It may have been cut short by your email app. You can turn bid alerts off in the app under Profile › Notifications.</p>`
  );

/** GET: asks first, so a link scanner opening the email doesn't turn anything off. */
export const unsubscribePage = (req: Request, res: Response) => {
  if (!verifyUnsubscribe(req.query.u, req.query.t)) return send(res, 400, badLink());
  send(
    res,
    200,
    page(
      'Stop bid alerts',
      `<h1>Stop bid alerts?</h1>
<p>You won't get outbid, ending-soon or auto-bid alerts by email or on your phone. You'll still see them in the app, and emails about orders and payments still come.</p>
<form method="post" action="${escapeHtml(unsubscribeAction(req))}"><button class="btn" type="submit">Stop bid alerts</button></form>
<p class="small" style="margin-top:20px;">Changed your mind later? Turn them back on in the app under Profile › Notifications.</p>`
    )
  );
};

/** POST: the button above, or a mail app's one-click unsubscribe. Turns off the three bid-alert switches. */
export const unsubscribe = async (req: Request, res: Response) => {
  const userId = req.query.u;
  if (!verifyUnsubscribe(userId, req.query.t)) return send(res, 400, badLink());
  try {
    await updatePreferences(userId, { outbid: false, ending_soon: false, autobid_max: false });
  } catch (err) {
    logger.error('Bid alert unsubscribe failed:', err);
    return send(
      res,
      500,
      page("That didn't work", `<h1>That didn't work</h1><p>Try again in a minute, or turn bid alerts off in the app under Profile › Notifications.</p>`)
    );
  }
  send(
    res,
    200,
    page(
      'Bid alerts are off',
      `<h1>Bid alerts are off</h1>
<p>We won't send outbid, ending-soon or auto-bid alerts any more. Emails about orders and payments still come.</p>
<p class="small">Turn them back on in the app under Profile › Notifications.</p>`
    )
  );
};
