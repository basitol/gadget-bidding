import { Router, Request, Response } from 'express';
import { body, param, query } from 'express-validator';
import { authenticate } from '../middlewares/auth.middleware';
import { handleValidationErrors } from '../middlewares/validation.middleware';
import { notificationMutationRateLimiter, paymentVerificationRateLimiter } from '../middlewares/security.middleware';
import { sendSuccess, sendError } from '../../utils/response';
import logger from '../../utils/logger';
import * as meService from '../../services/buyer/me.service';
import * as watchlistService from '../../services/buyer/watchlist.service';
import * as autoBidService from '../../services/buyer/autobid.service';
import * as savedSearchService from '../../services/buyer/savedSearch.service';
import * as savedCardService from '../../services/buyer/savedCard.service';
import * as ratingService from '../../services/buyer/rating.service';
import * as authService from '../../services/auth/auth.service';
import * as missedPaymentService from '../../services/buyer/missedPayment.service';
import { recordAuditEventSafe } from '../../services/audit/audit.service';
import * as privacyService from '../../services/buyer/privacy.service';
import * as auctionResultService from '../../services/buyer/auctionResult.service';
import * as contactService from '../../services/buyer/contact.service';
import * as socialLinkService from '../../services/auth/socialLink.service';
import { codeSendRateLimiter, otpRateLimiter } from '../middlewares/security.middleware';
import * as gadgetController from '../controllers/gadget.controller';
import { uploadGadgetImages } from '../middlewares/upload.middleware';
import { uploadRateLimiter } from '../middlewares/security.middleware';
import { biddingGate } from '../middlewares/appGate.middleware';
import { idempotent } from '../middlewares/idempotency.middleware';
import rateLimit from 'express-rate-limit';
import { sharedRateLimitStore } from '../middlewares/rateLimitStore';
import { authRateLimiter } from '../middlewares/security.middleware';
import * as withdrawalAccount from '../../services/buyer/withdrawalAccount.service';
import { ReauthError } from '../../services/auth/reauth.service';

/**
 * /api/v1/me — the signed-in buyer's own things: profile, watchlist, auto-bids, alerts,
 * saved cards, ratings and bids.
 */
const router: Router = Router();
router.use(authenticate);

/** Wraps a handler: 400 with the error message on failure. */
const handle =
  (fn: (req: Request, userId: string) => Promise<unknown>, okMessage?: string) =>
  async (req: Request, res: Response) => {
    try {
      if (!req.user) return sendError(res, 'User not authenticated', 401);
      sendSuccess(res, await fn(req, req.user.user_id), okMessage);
    } catch (error: any) {
      logger.warn(`${req.method} ${req.originalUrl}: ${error?.message}`);
      sendError(res, error?.message || 'Something went wrong', 400);
    }
  };

const uuid = (name: string) => param(name).isUUID().withMessage('Invalid id');
const mutate = [notificationMutationRateLimiter];

/* ---- How an auction ended for me ---- */
router.get('/auction-result/:auctionId', [uuid('auctionId')], handleValidationErrors,
  handle((req, uid) => auctionResultService.getAuctionResult(uid, req.params.auctionId as string)));

/** The "Confirm it's you" token (POST /auth/reauth) a sensitive change carries. */
const reauthOf = (req: Request) => ({ token: req.body?.reauth_token, sid: req.user?.sid });

/* ---- Withdrawal account (buyers): a bank account in their own name ---- */

/** Errors keep their status and code (the app shows the message; REAUTH_* reopens "Confirm it's you"). */
const withdrawalHandle =
  (fn: (req: Request, userId: string) => Promise<unknown>, okMessage?: string) =>
  async (req: Request, res: Response) => {
    try {
      if (!req.user) return sendError(res, 'User not authenticated', 401);
      sendSuccess(res, await fn(req, req.user.user_id), okMessage);
    } catch (error: any) {
      if (error instanceof withdrawalAccount.WithdrawalAccountError || error instanceof ReauthError) {
        const status = error instanceof ReauthError ? 403 : error.status;
        return res.status(status).json({ success: false, error: error.message, code: (error as any).code });
      }
      logger.error(`${req.method} ${req.originalUrl}:`, error);
      sendError(res, 'Something went wrong. Try again.', 500);
    }
  };

/** Each check is a call to the bank. */
const withdrawalCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  store: sharedRateLimitStore('withdrawal_account_check'),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many account checks. Wait a few minutes and try again.' },
});

router.get('/withdrawal-account', withdrawalHandle((_req, uid) => withdrawalAccount.getWithdrawalAccount(uid)));
router.get(
  '/withdrawal-account/check',
  withdrawalCheckLimiter,
  [
    query('bank_code').isString().trim().notEmpty().withMessage('Pick your bank.'),
    query('account_number').isString().trim().matches(/^\d{10}$/).withMessage('Account numbers are 10 digits.'),
  ],
  handleValidationErrors,
  withdrawalHandle((req, uid) =>
    withdrawalAccount.checkWithdrawalAccount(uid, {
      bankCode: String(req.query.bank_code),
      accountNumber: String(req.query.account_number),
    })
  )
);
router.put(
  '/withdrawal-account',
  authRateLimiter,
  [
    body('bank_code').isString().trim().notEmpty().withMessage('Pick your bank.'),
    body('account_number').isString().trim().matches(/^\d{10}$/).withMessage('Account numbers are 10 digits.'),
  ],
  handleValidationErrors,
  withdrawalHandle(
    (req, uid) =>
      withdrawalAccount.setWithdrawalAccount(
        uid,
        { bankCode: String(req.body.bank_code).trim(), accountNumber: String(req.body.account_number).trim() },
        { token: req.body?.reauth_token, sid: req.user?.sid },
        req
      ),
    'Withdrawal account saved'
  )
);

/* ---- Change email or phone with a code (sent to the new one); starting needs reauth_token ---- */
router.post('/contact/start', codeSendRateLimiter,
  [body('kind').isIn(['email', 'phone']), body('value').isString().isLength({ min: 3, max: 255 })],
  handleValidationErrors,
  handle((req, uid) => contactService.startContactChange(uid, req.body.kind, req.body.value, reauthOf(req)), 'We sent you a code'));
router.post('/contact/resend', codeSendRateLimiter, [body('verification_id').isUUID()], handleValidationErrors,
  handle((req, uid) => contactService.resendContactCode(uid, req.body.verification_id), 'We sent a new code'));
router.post('/contact/verify', otpRateLimiter,
  [body('verification_id').isUUID(), body('code').isString().isLength({ min: 4, max: 8 })],
  handleValidationErrors,
  handle(async (req, uid) => {
    // Other sessions are signed out; this one stays.
    await contactService.finishContactChange(uid, req.body.verification_id, req.body.code, req.user?.sid);
    return { user: await authService.getPublicUser(uid), profile: await meService.getProfile(uid) };
  }, 'Saved'));

/* ---- Sign in with Google / Apple: link while signed in (needs reauth_token) ---- */
const socialLinkFail = (res: Response, error: any) => {
  if (error instanceof socialLinkService.SocialLinkError) {
    return res.status(error.status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
  }
  sendError(res, error?.message || 'That didn’t work. Try again.', 400);
};
router.get('/social-accounts', async (req: Request, res: Response) => {
  try {
    sendSuccess(res, await socialLinkService.listLinkedAccounts(req.user!.user_id));
  } catch (error) {
    socialLinkFail(res, error);
  }
});
router.post(
  '/social-accounts',
  ...mutate,
  [body('provider').isIn(['google', 'apple']).withMessage('Choose Google or Apple.'), body('id_token').isString().isLength({ min: 10, max: 5000 })],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      const result = await socialLinkService.linkSocialAccount(req.user!.user_id, req.body, reauthOf(req), req);
      sendSuccess(res, result, `${req.body.provider === 'apple' ? 'Apple' : 'Google'} is linked`);
    } catch (error) {
      socialLinkFail(res, error);
    }
  }
);

/* ---- Profile ---- */
router.get('/summary', handle((_req, uid) => meService.summary(uid)));
router.get('/profile', handle((_req, uid) => meService.getProfile(uid)));
/**
 * Delete my account { reauth_token }: refused while an order, dispute, live lead or wallet balance is
 * open, and without "Confirm it's you".
 */
router.delete('/account', ...mutate, handle((req, uid) => authService.deleteAccount(uid, reauthOf(req)), 'Your account is deleted'));
router.put(
  '/profile',
  ...mutate,
  [
    body('full_name').optional().isString(),
    body('username').optional().isString(),
    body('avatar_url').optional({ nullable: true }).isString(),
    body('phone_number').optional().isString().isLength({ max: 20 }),
  ],
  handleValidationErrors,
  handle(async (req, uid) => {
    await meService.updateProfile(uid, req.body);
    return { user: await authService.getPublicUser(uid), profile: await meService.getProfile(uid) };
  }, 'Profile updated')
);

/* ---- Privacy & your data ---- */
/** The three "What we use" switches, the account email and any open data request. */
router.get('/privacy', handle((_req, uid) => privacyService.getPrivacy(uid)));
router.put(
  '/privacy',
  ...mutate,
  [
    body('marketing_emails').optional().isBoolean(),
    body('personalised_picks').optional().isBoolean(),
    body('usage_stats').optional().isBoolean(),
  ],
  handleValidationErrors,
  handle((req, uid) => privacyService.updatePrivacy(uid, req.body), 'Saved')
);
/** "Request my data": one open request at a time; our team emails a link within 7 days. */
router.post('/data-request', ...mutate, handle((req, uid) => privacyService.requestData(uid, req)));
/** Help › "Was this helpful?" */
router.post(
  '/help-feedback',
  ...mutate,
  [body('article').isString().isLength({ min: 2, max: 80 }), body('helpful').isBoolean()],
  handleValidationErrors,
  handle((req, uid) => privacyService.recordHelpFeedback(uid, req.body.article, req.body.helpful), 'Thanks for telling us')
);

/* ---- Bids ---- */
router.get(
  '/bids',
  [query('tab').optional().isIn(['bidding', 'won', 'lost'])],
  handleValidationErrors,
  handle((req, uid) => meService.myBids(uid, (req.query.tab as meService.BidTab) || 'bidding'))
);

/* ---- Watchlist ---- */
router.get(
  '/watchlist',
  [query('filter').optional().isIn(['all', 'ending_soon', 'starting_soon'])],
  handleValidationErrors,
  handle((req, uid) => watchlistService.list(uid, (req.query.filter as watchlistService.WatchFilter) || 'all'))
);
router.get('/watchlist/ids', handle((_req, uid) => watchlistService.watchedIds(uid)));
router.put('/watchlist/:auctionId', ...mutate, [uuid('auctionId')], handleValidationErrors,
  handle(async (req, uid) => {
    await watchlistService.watch(uid, req.params.auctionId);
    return { watching: true };
  }, 'Added to your watchlist'));
router.delete('/watchlist/:auctionId', ...mutate, [uuid('auctionId')], handleValidationErrors,
  handle(async (req, uid) => {
    await watchlistService.unwatch(uid, req.params.auctionId);
    return { watching: false };
  }, 'Removed from your watchlist'));

/* ---- Auto-bid ---- */
router.get('/auto-bids/:auctionId', [uuid('auctionId')], handleValidationErrors,
  handle((req, uid) => autoBidService.getAutoBid(uid, req.params.auctionId)));
router.put('/auto-bids/:auctionId', ...mutate, ...biddingGate,
  [
    uuid('auctionId'),
    body('max_amount').isFloat({ gt: 0 }).withMessage('Enter your maximum bid'),
    body('notify_on_max').optional().isBoolean(),
  ],
  handleValidationErrors,
  handle((req, uid) =>
    autoBidService.setAutoBid(uid, req.params.auctionId, Number(req.body.max_amount), req.body.notify_on_max !== false),
    'Auto-bid is on'));
router.delete('/auto-bids/:auctionId', ...mutate, [uuid('auctionId')], handleValidationErrors,
  handle(async (req, uid) => {
    await autoBidService.cancelAutoBid(uid, req.params.auctionId);
    return { is_active: false };
  }, 'Auto-bid is off'));

/* ---- Saved searches / alerts ---- */
router.get('/saved-searches', handle((_req, uid) => savedSearchService.list(uid)));
router.post('/saved-searches', ...mutate,
  [
    body('query').optional().isString().isLength({ max: 120 }),
    body('category_slug').optional().isString().isLength({ max: 100 }),
    body('max_price').optional({ nullable: true }).isFloat({ gt: 0 }),
    body('condition').optional({ nullable: true }).isIn(['any', 'new', 'a_or_better', 'b_or_better']),
  ],
  handleValidationErrors,
  handle((req, uid) => savedSearchService.create(uid, req.body), "We'll tell you when it's listed"));
router.put('/saved-searches/:id', ...mutate, [uuid('id'), body('enabled').isBoolean()], handleValidationErrors,
  handle((req, uid) => savedSearchService.setEnabled(uid, req.params.id, req.body.enabled)));
router.delete('/saved-searches/:id', ...mutate, [uuid('id')], handleValidationErrors,
  handle(async (req, uid) => {
    await savedSearchService.remove(uid, req.params.id);
    return { removed: true };
  }, 'Alert removed'));

/* ---- Saved cards ---- */
router.get('/cards', handle((_req, uid) => savedCardService.list(uid)));
/** "+ Add a card": a ₦50 card-only Paystack checkout, refunded once the card is saved. */
router.post('/cards/add', ...mutate, handle((_req, uid) => savedCardService.startCardCheck(uid)));
/** After the Paystack page: save the card and refund the ₦50. */
router.post('/cards/add/verify', paymentVerificationRateLimiter,
  [
    body('reference')
      .isString()
      .trim()
      .matches(/^[A-Za-z0-9_-]{6,100}$/)
      .withMessage(savedCardService.CARD_CHECK_FAILED),
  ],
  handleValidationErrors,
  handle((req, uid) => savedCardService.finishCardCheck(uid, req.body.reference)));
router.delete('/cards/:id', ...mutate, [uuid('id')], handleValidationErrors,
  handle(async (req, uid) => {
    await savedCardService.remove(uid, req.params.id);
    return savedCardService.list(uid);
  }, 'Card removed'));
router.put('/cards/:id/default', ...mutate, [uuid('id')], handleValidationErrors,
  handle(async (req, uid) => {
    await savedCardService.makeDefault(uid, req.params.id);
    return savedCardService.list(uid);
  }, 'Default card updated'));
router.post('/orders/:orderId/pay-with-card', ...mutate,
  [uuid('orderId'), body('card_id').isUUID().withMessage('Choose a card')],
  handleValidationErrors,
  idempotent('order.pay.card'), // Idempotency-Key: a retry or double tap charges the card once
  handle((req, uid) => savedCardService.payOrder(uid, req.params.orderId, req.body.card_id), 'Payment successful'));

/* ---- Ratings ---- */
router.get('/ratings/:orderId', [uuid('orderId')], handleValidationErrors,
  handle((req, uid) => ratingService.getMyRatingForOrder(uid, req.params.orderId)));
router.post('/ratings', ...mutate,
  [
    body('order_id').isUUID(),
    body('score').isInt({ min: 1, max: 5 }).withMessage('Pick 1 to 5 stars'),
    body('comment').optional().isString().isLength({ max: 500 }),
    body('well_packed').optional({ nullable: true }).isBoolean({ strict: true }).withMessage('Answer yes or no'),
  ],
  handleValidationErrors,
  handle((req, uid) => ratingService.rateOrder(uid, req.body.order_id, Number(req.body.score), req.body.comment, req.body.well_packed),
    'Thanks for rating'));

/* ---- Missed payments (time to pay ran out) ---- */
router.get('/missed-payments', handle((_req, uid) => missedPaymentService.listMissedPayments(uid)));
router.get('/missed-payments/:id', [uuid('id')], handleValidationErrors,
  handle((req, uid) => missedPaymentService.getMissedPayment(uid, req.params.id)));
/** Pay every unpaid ₦5,000 missed-payment fee from the wallet so the buyer can bid again. */
router.post('/missed-payments/fee', paymentVerificationRateLimiter, idempotent('fee.missed_payment'), async (req: Request, res: Response) => {
  if (!req.user) return sendError(res, 'User not authenticated', 401);
  try {
    const result = await missedPaymentService.payFees(req.user.user_id);
    if (result.paid > 0) {
      recordAuditEventSafe({
        req,
        action: 'missed_payment_fee_paid',
        resourceType: 'user',
        resourceId: req.user.user_id,
        changes: { amount: result.paid, reference: result.reference },
      });
    }
    sendSuccess(res, result, result.paid > 0 ? 'Fee paid. You can bid again.' : 'Nothing to pay');
  } catch (error: any) {
    if (error instanceof missedPaymentService.MissedPaymentFeeError) {
      return res.status(error.status).json({ success: false, error: error.message, ...(error.code && { code: error.code }) });
    }
    logger.error('Missed payment fee error:', error);
    sendError(res, 'That didn’t go through. Try again.', 500);
  }
});

/* ---- Photos for a problem report (same storage as listing photos) ---- */
router.post('/uploads', uploadRateLimiter, (req: Request, res: Response, next) => {
  uploadGadgetImages(req, res, (err: unknown) => {
    if (!err) return next();
    const e = err as { code?: string; message?: string };
    if (e.code === 'LIMIT_FILE_SIZE') return sendError(res, 'Each photo must be 5MB or smaller', 400);
    if (e.code === 'LIMIT_FILE_COUNT') return sendError(res, 'Add up to 4 photos', 400);
    return sendError(res, e.message || "That photo didn't upload. Try again.", 400);
  });
}, gadgetController.uploadImages);

export default router;
