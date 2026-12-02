import { Router, Request, Response } from 'express';
import { authenticate, adminOnly } from '../middlewares/auth.middleware';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import * as live from '../../services/admin/liveAuctions.service';
import { pageFrom, paginationOf } from '../../services/admin/paging';

/**
 * Live auctions (/api/v1/admin/live-auctions), area "auctions", read only (GET = view):
 *   GET /?tab=live|ending|scheduled|ended&search=&page=   stats, tab counts and a page of auctions
 *   GET /activity                                         the latest bids across every auction
 *   GET /:id                                              one auction: numbers, listing, fair-bidding checks
 *   GET /:id/bids?page=                                   its bid history (admins see who bid)
 * Cancelling: POST /admin/auctions/:id/cancel, /cancel-request/approve, /cancel-request/decline (admin.routes).
 */
const router: Router = Router();
router.use(authenticate, adminOnly);

const fail = (res: Response, error: any, what: string) => {
  if (error instanceof live.LiveAuctionError) return sendError(res, error.message, error.status);
  logger.error(`Live auctions ${what} error:`, error);
  sendError(res, 'We couldn’t load this. Try again.', 500);
};

router.get('/', async (req: Request, res: Response) => {
  try {
    const raw = String(req.query.tab || 'live');
    const tab = (live.BOARD_TABS as string[]).includes(raw) ? (raw as live.BoardTab) : 'live';
    const page = pageFrom(req, 10);
    const result = await live.board(tab, String(req.query.search ?? ''), page);
    res.json({
      success: true,
      data: result.items,
      pagination: paginationOf(page, result.total),
      stats: result.stats,
      counts: result.counts,
    });
  } catch (error) {
    fail(res, error, 'board');
  }
});

router.get('/activity', async (_req: Request, res: Response) => {
  try {
    sendSuccess(res, await live.bidActivity(6));
  } catch (error) {
    fail(res, error, 'activity');
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    sendSuccess(res, await live.auctionDetail(String(req.params.id), req.user!.user_id));
  } catch (error) {
    fail(res, error, 'detail');
  }
});

router.get('/:id/bids', async (req: Request, res: Response) => {
  try {
    const page = pageFrom(req, 6);
    const result = await live.auctionBids(String(req.params.id), page);
    res.json({ success: true, data: result.items, pagination: paginationOf(page, result.total) });
  } catch (error) {
    fail(res, error, 'bids');
  }
});

export default router;
