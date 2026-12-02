import { Request, Response } from 'express';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import { recordAuditEventSafe } from '../../services/audit/audit.service';
import { CaseDeskError, caseDesk, caseQueue, takeCase } from '../../services/admin/caseDesk.service';

/** Disputes desk: GET /admin/disputes/queue, GET /admin/disputes/:id/desk, POST /admin/disputes/:id/take. */

const fail = (res: Response, error: any, what: string) => {
  if (error instanceof CaseDeskError) return sendError(res, error.message, error.status);
  logger.error(`Admin disputes desk ${what} error:`, error);
  return sendError(res, 'That didn’t work. Try again.', 500);
};

/** { data, pagination, counts: { open, waiting, resolved }, review_target } */
export const getCaseQueue = async (req: Request, res: Response) => {
  try {
    const out = await caseQueue(req.query.tab, req.query.page, req.query.limit);
    res.json({
      success: true,
      data: out.data,
      pagination: out.pagination,
      counts: out.counts,
      review_target: out.review_target,
    });
  } catch (error) {
    fail(res, error, 'queue');
  }
};

export const getCaseDesk = async (req: Request, res: Response) => {
  try {
    sendSuccess(res, await caseDesk(String(req.params.id)));
  } catch (error) {
    fail(res, error, 'case');
  }
};

export const takeCaseForMe = async (req: Request, res: Response) => {
  try {
    const out = await takeCase(String(req.params.id), req.user!.user_id);
    recordAuditEventSafe({ req, action: 'dispute_take', resourceType: 'dispute', resourceId: String(req.params.id), changes: {} });
    sendSuccess(res, out, 'This case is yours now.');
  } catch (error) {
    fail(res, error, 'take');
  }
};
