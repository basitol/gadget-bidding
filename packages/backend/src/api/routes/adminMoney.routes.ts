import { Router, Request, Response } from 'express';
import { param, query } from 'express-validator';
import { authenticate, adminOnly } from '../middlewares/auth.middleware';
import { handleValidationErrors } from '../middlewares/validation.middleware';
import { adminMutationRateLimiter } from '../middlewares/security.middleware';
import { recordAuditEventSafe } from '../../services/audit/audit.service';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import { pageFrom, paginationOf } from '../../services/admin/paging';
import * as money from '../../services/admin/money.service';

/**
 * Admin › Payouts & escrow (mounted at /api/v1/admin/money). Read-only views over money we already
 * record; the one POST emails a seller their payout statement. Paying, failing, holding and
 * releasing stay on their existing routes (seller-payouts, orders). Areas (permissions.ts):
 * /money/refunds is Refunds, the rest is Escrow & payouts; both need 2-step on.
 */
const router: Router = Router();
router.use(authenticate, adminOnly);

const fail = (res: Response, error: unknown, fallback: string) => {
  if (error instanceof money.MoneyError) return sendError(res, error.message, error.status);
  logger.error(`${fallback}:`, error);
  sendError(res, fallback, 500);
};

const search = query('search').optional().isString().isLength({ max: 100 });
const page = query('page').optional().isInt({ min: 1, max: 10_000 });
const searchOf = (req: Request) => (typeof req.query.search === 'string' ? req.query.search : undefined);

/** GET /admin/money/payouts/summary — stat cards, tab counts, next run, Paystack mode. */
router.get('/payouts/summary', async (_req: Request, res: Response) => {
  try {
    sendSuccess(res, await money.payoutsSummary());
  } catch (error) {
    fail(res, error, "Couldn't load payouts");
  }
});

/** GET /admin/money/payouts?tab=due|held|paid|failed|refunds&search=&page= */
router.get(
  '/payouts',
  [query('tab').optional().isIn(['due', 'held', 'paid', 'failed', 'refunds']), search, page],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      const p = pageFrom(req, 20);
      const r = await money.listPayoutRows((req.query.tab as money.PayoutTab) ?? 'due', searchOf(req), p);
      res.json({ success: true, data: r.items, pagination: paginationOf(p, r.total) });
    } catch (error) {
      fail(res, error, "Couldn't load payouts");
    }
  }
);

/** GET /admin/money/payouts/:id — one 6 pm payout: orders, what happened, transfer details. */
router.get('/payouts/:id', [param('id').isUUID()], handleValidationErrors, async (req: Request, res: Response) => {
  try {
    sendSuccess(res, await money.getPayout(req.params.id as string));
  } catch (error) {
    fail(res, error, "Couldn't load this payout");
  }
});

/** POST /admin/money/payouts/:id/statement — email the seller this payout's statement (their own email). */
router.post(
  '/payouts/:id/statement',
  adminMutationRateLimiter,
  [param('id').isUUID()],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      const r = await money.emailPayoutStatement(req.params.id as string);
      recordAuditEventSafe({
        req,
        action: 'seller_payout_statement_emailed',
        resourceType: 'seller_payout',
        resourceId: req.params.id as string,
        changes: { reference: r.reference, sent_to: r.sent_to },
      });
      sendSuccess(res, r, `Statement sent to ${r.sent_to}`);
    } catch (error) {
      fail(res, error, "Couldn't send the statement");
    }
  }
);

/** GET /admin/money/runs — the next 6 pm run (who'd be paid, who's left out and why) and recent runs. */
router.get('/runs', async (_req: Request, res: Response) => {
  try {
    sendSuccess(res, await money.getRuns());
  } catch (error) {
    fail(res, error, "Couldn't load payout runs");
  }
});

const ledgerFilter = query('filter').optional().isIn(['all', 'in', 'out', 'fees']);

/** GET /admin/money/ledger?filter=all|in|out|fees&search=&page= — every naira in and out of escrow. */
router.get('/ledger', [ledgerFilter, search, page], handleValidationErrors, async (req: Request, res: Response) => {
  try {
    const p = pageFrom(req, 20);
    const r = await money.getLedger((req.query.filter as 'all' | 'in' | 'out' | 'fees') ?? 'all', searchOf(req), p);
    res.json({ success: true, data: r.items, pagination: paginationOf(p, r.total), counts: r.counts, stats: r.stats });
  } catch (error) {
    fail(res, error, "Couldn't load the escrow ledger");
  }
});

/** GET /admin/money/ledger/export?filter=&search= — the same entries as CSV text ({ filename, csv }). */
router.get('/ledger/export', [ledgerFilter, search], handleValidationErrors, async (req: Request, res: Response) => {
  try {
    const r = await money.exportLedger((req.query.filter as 'all' | 'in' | 'out' | 'fees') ?? 'all', searchOf(req));
    recordAuditEventSafe({ req, action: 'escrow_ledger_exported', resourceType: 'escrow_ledger', changes: { rows: r.rows, filter: req.query.filter ?? 'all' } });
    sendSuccess(res, r);
  } catch (error) {
    fail(res, error, "Couldn't export the escrow ledger");
  }
});

/** GET /admin/money/reconciliation?day=YYYY-MM-DD — our side of a day; Paystack's side isn't connected yet. */
router.get(
  '/reconciliation',
  [query('day').optional().matches(/^\d{4}-\d{2}-\d{2}$/)],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      sendSuccess(res, await money.getReconciliation(req.query.day as string | undefined));
    } catch (error) {
      fail(res, error, "Couldn't load reconciliation");
    }
  }
);

/** GET /admin/money/settings — Paystack mode and masked keys, how buyers pay, the payout schedule (read-only). */
router.get('/settings', (_req: Request, res: Response) => {
  try {
    sendSuccess(res, money.getPaymentSettings());
  } catch (error) {
    fail(res, error, "Couldn't load payment settings");
  }
});

/** GET /admin/money/refunds?tab=waiting|processing|done|failed&search=&page= */
router.get(
  '/refunds',
  [query('tab').optional().isIn(['waiting', 'processing', 'done', 'failed']), search, page],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      const p = pageFrom(req, 20);
      const r = await money.listRefunds((req.query.tab as money.RefundTab) ?? 'waiting', searchOf(req), p);
      res.json({ success: true, data: r.items, pagination: paginationOf(p, r.total), counts: r.counts, stats: r.stats });
    } catch (error) {
      fail(res, error, "Couldn't load refunds");
    }
  }
);

/** GET /admin/money/refunds/:key — o-<order id> (an order's refund) or p-<payment id> (an extra payment sent back). */
router.get(
  '/refunds/:key',
  [param('key').matches(/^[op]-[0-9a-f-]{36}$/i)],
  handleValidationErrors,
  async (req: Request, res: Response) => {
    try {
      sendSuccess(res, await money.getRefund(req.params.key as string));
    } catch (error) {
      fail(res, error, "Couldn't load this refund");
    }
  }
);

export default router;
