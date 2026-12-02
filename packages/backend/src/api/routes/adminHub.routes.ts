import { Router, Request, Response } from 'express';
import { authenticate, adminOnly } from '../middlewares/auth.middleware';
import { adminMutationRateLimiter } from '../middlewares/security.middleware';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import { recordAuditEventSafe } from '../../services/audit/audit.service';
import * as hub from '../../services/seller/hub.service';
import * as desk from '../../services/admin/hubDesk.service';

/**
 * Hub desk (/admin/hub, the "inspections" area: GET needs view, anything else manage).
 *
 *   GET   /orders/:id                 the order page (Inspection hub › GV-20972)
 *   PUT   /orders/:id/shelf           { shelf } where it sits ("A-03")
 *   POST  /orders/:id/rider-collected a booked rider collected it (→ on its way to the hub)
 *   POST  /orders/:id/handed-back     a failed item went back to its seller
 *   GET   /counter?mode=&code=        Check in / out: find an order by its code, who may hand it over
 *   POST  /counter                    { order_id, mode, person, id_checked, shelf? } record it
 *   GET   /stock                      what's on the shelves
 *   GET   /deliveries                 rider jobs, our riders and the delivery windows
 *   PUT   /jobs/:orderId/:kind        { rider_id?, window_start? }
 *   POST  /jobs/:orderId/:kind/out    it left with the rider
 *   POST  /jobs/:orderId/:kind/done   delivered / back at the seller's shop
 *   POST  /riders                     { full_name, phone, bike_plate? }
 *   PATCH /riders/:id                 { off_today } | { removed: true }
 *
 * Recording the inspection still uses POST /admin/orders/:id/inspection.
 */
const router: Router = Router();
router.use(authenticate, adminOnly);

const failed = (res: Response, error: any, what: string) => {
  if (error instanceof hub.HubError) {
    res.status(error.status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
    return;
  }
  logger.error(`Admin hub ${what} error:`, error);
  // adminUpdateOrder and case.service refuse with a plain Error and a sentence ("hasn't passed the hub
  // check yet"); anything else (a database error) gets the generic line.
  const plain = error?.constructor === Error && typeof error.message === 'string' && error.message.length < 300;
  sendError(res, plain ? error.message : 'That didn’t work. Try again.', plain ? 400 : 500);
};

const act =
  (
    action: string,
    fn: (id: string) => Promise<{ id: string; orderNumber?: string; order_number?: string }>,
    message: string
  ) =>
  async (req: Request, res: Response) => {
    const id = String(req.params.id);
    try {
      const out = await fn(id);
      recordAuditEventSafe({
        req,
        action,
        resourceType: 'order',
        resourceId: id,
        changes: { order_number: out.orderNumber ?? out.order_number },
      });
      sendSuccess(res, out, message);
    } catch (error: any) {
      if (error instanceof hub.HubError) return sendError(res, error.message, error.status);
      logger.error(`Admin hub ${action} error:`, error);
      sendError(res, 'That didn’t work. Try again.', 500);
    }
  };

/** A read: send what the service returns. */
const read = (what: string, fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    sendSuccess(res, await fn(req));
  } catch (error) {
    failed(res, error, what);
  }
};

/** A change: run it, write the audit row, say what happened. */
const change =
  (action: string, fn: (req: Request) => Promise<{ order_id?: string; order_number?: string; id?: string } & Record<string, unknown>>, message: string) =>
  async (req: Request, res: Response) => {
    try {
      const out = await fn(req);
      recordAuditEventSafe({
        req,
        action,
        resourceType: out.order_id ? 'order' : 'rider',
        resourceId: out.order_id ?? out.id ?? String(req.params.id ?? ''),
        changes: { ...(req.body ?? {}), order_number: out.order_number },
      });
      sendSuccess(res, out, message);
    } catch (error) {
      failed(res, error, action);
    }
  };

router.get('/orders/:id', read('order', req => desk.getHubOrder(String(req.params.id))));
router.put(
  '/orders/:id/shelf',
  adminMutationRateLimiter,
  change('hub_shelf', async req => {
    const out = await desk.setShelf(String(req.params.id), req.body?.shelf);
    return { order_id: out.id, order_number: out.order_number, shelf: out.shelf };
  }, 'Shelf saved.')
);
router.post(
  '/orders/:id/rider-collected',
  adminMutationRateLimiter,
  act('hub_rider_collected', hub.markRiderCollected, 'Marked collected. It’s on its way to the hub.')
);
router.post(
  '/orders/:id/handed-back',
  adminMutationRateLimiter,
  act('hub_handed_back', hub.markHandedBack, 'Marked as back with the seller.')
);

router.get('/counter', read('counter', req => desk.lookupCounter(req.query.mode, req.query.code)));
router.post(
  '/counter',
  adminMutationRateLimiter,
  change(
    'hub_counter_handover',
    req => desk.recordHandover(req.user!.user_id, req.body ?? {}),
    'Recorded.'
  )
);

router.get('/stock', read('stock', () => desk.getStock()));
router.get('/deliveries', read('deliveries', () => desk.getDeliveries()));
router.put(
  '/jobs/:orderId/:kind',
  adminMutationRateLimiter,
  change('hub_job_update', req => desk.updateJob(String(req.params.orderId), req.params.kind, req.body ?? {}), 'Job updated.')
);
router.post(
  '/jobs/:orderId/:kind/out',
  adminMutationRateLimiter,
  change('hub_job_out', req => desk.jobOut(String(req.params.orderId), req.params.kind), 'Handed to the rider.')
);
router.post(
  '/jobs/:orderId/:kind/done',
  adminMutationRateLimiter,
  change('hub_job_done', req => desk.jobDone(String(req.params.orderId), req.params.kind), 'Marked done.')
);
router.post(
  '/riders',
  adminMutationRateLimiter,
  change('hub_rider_add', req => desk.addRider(req.body ?? {}), 'Rider added.')
);
router.patch(
  '/riders/:id',
  adminMutationRateLimiter,
  change('hub_rider_update', req => desk.updateRider(String(req.params.id), req.body ?? {}), 'Rider updated.')
);

export default router;
