import { Router, Request, Response } from 'express';
import { authenticate, adminOnly } from '../middlewares/auth.middleware';
import { adminMutationRateLimiter } from '../middlewares/security.middleware';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import * as auditService from '../../services/audit/audit.service';
import * as review from '../../services/admin/listingReview.service';
import { pageFrom, paginationOf } from '../../services/admin/paging';
import { cleanChecklist } from '@gadget-bidding/shared';

/**
 * Listing review (/api/v1/admin/listing-review), area "listings" (GET = view, POST = manage):
 *   GET  /?status=pending|listed|changes|rejected|all&search=&page=   the queue, its counts and today's numbers
 *   GET  /:id                                    one listing with its checks and the seller's history
 *   POST /:id/approve          { checklist }     approve and put it live
 *   POST /:id/request-changes  { reasons, note } send it back; the seller fixes it and sends it again
 *   POST /:id/turn-down        { reason }        reject for good (the seller can't send it again)
 */
const router: Router = Router();
router.use(authenticate, adminOnly);

const PAGE_SIZE = 8;

const fail = (res: Response, error: any, what: string) => {
  if (error instanceof review.ReviewError) return sendError(res, error.message, error.status);
  logger.error(`Listing review ${what} error:`, error);
  sendError(res, error?.message || 'That didn’t work. Try again.', 400);
};

router.get('/', async (req: Request, res: Response) => {
  try {
    const raw = String(req.query.status || 'pending');
    const tab = (review.QUEUE_TABS as string[]).includes(raw) ? (raw as review.QueueTab) : 'pending';
    const page = pageFrom(req, PAGE_SIZE);
    const [list, summary] = await Promise.all([
      review.listQueue(tab, String(req.query.search ?? ''), page),
      review.queueSummary(),
    ]);
    res.json({ success: true, data: list.items, pagination: paginationOf(page, list.total), summary });
  } catch (error) {
    logger.error('Listing review queue error:', error);
    sendError(res, 'We couldn’t load the queue. Try again.', 500);
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return sendError(res, 'Listing not found', 404);
    const listing = await review.getListingForReview(id);
    if (!listing) return sendError(res, 'Listing not found', 404);
    sendSuccess(res, listing);
  } catch (error) {
    logger.error('Listing review detail error:', error);
    sendError(res, 'We couldn’t load this listing. Try again.', 500);
  }
});

router.post('/:id/approve', adminMutationRateLimiter, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const gadget = await review.approveListing(id, req.user!.user_id, req.body ?? {});
    auditService.recordAuditEventSafe({
      req,
      action: 'gadget_approve',
      resourceType: 'gadget',
      resourceId: id,
      changes: { title: (gadget as any)?.title ?? null, checklist: cleanChecklist(req.body?.checklist) },
    });
    sendSuccess(res, gadget, 'Approved. It’s live.');
  } catch (error) {
    fail(res, error, 'approve');
  }
});

router.post('/:id/request-changes', adminMutationRateLimiter, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const gadget = await review.requestChanges(id, req.user!.user_id, req.body ?? {});
    auditService.recordAuditEventSafe({
      req,
      action: 'gadget_changes_requested',
      resourceType: 'gadget',
      resourceId: id,
      changes: { reasons: (gadget as any)?.change_reasons ?? [], reason: (gadget as any)?.rejection_reason ?? null },
    });
    sendSuccess(res, gadget, 'Sent back to the seller');
  } catch (error) {
    fail(res, error, 'request changes');
  }
});

router.post('/:id/turn-down', adminMutationRateLimiter, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const gadget = await review.turnDown(id, req.user!.user_id, req.body ?? {});
    auditService.recordAuditEventSafe({
      req,
      action: 'gadget_turn_down',
      resourceType: 'gadget',
      resourceId: id,
      changes: { reason: (gadget as any)?.rejection_reason ?? null },
    });
    sendSuccess(res, gadget, 'Listing rejected');
  } catch (error) {
    fail(res, error, 'turn down');
  }
});

export default router;
