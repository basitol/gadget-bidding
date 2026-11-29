import { Request, Response, Router } from 'express';
import { authenticate, adminOnly } from '../middlewares/auth.middleware';
import { adminMutationRateLimiter } from '../middlewares/security.middleware';
import { sendError, sendSuccess } from '../../utils/response';
import logger from '../../utils/logger';
import * as team from '../../services/admin/team.service';
import { Page, Paged, pageFrom, sendPage } from '../../services/admin/paging';

/**
 * Settings › Team, Invite, Roles & permissions, My account (mounted at /api/v1/admin).
 * adminOnly maps /team and /roles to "Team & roles", /approvals to "Users", and /me to everyone.
 */
const router: Router = Router();

router.use(['/me', '/team', '/roles', '/approvals'], authenticate, adminOnly, adminMutationRateLimiter);

const fail = (req: Request, res: Response, error: any) => {
  if (error instanceof team.TeamError) {
    return res.status(error.status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
  }
  logger.error(`Team route ${req.method} ${req.originalUrl} failed:`, error);
  sendError(res, 'That didn’t work. Try again.', 500);
};

const handle =
  (fn: (req: Request) => Promise<unknown>, message?: string) =>
  async (req: Request, res: Response) => {
    try {
      sendSuccess(res, await fn(req), message);
    } catch (error: any) {
      fail(req, res, error);
    }
  };

/** A list a page at a time: `?page=`, answered as `{ data, pagination }`. */
const paged =
  (limit: number, fn: (req: Request, p: Page) => Promise<Paged<unknown>>) =>
  async (req: Request, res: Response) => {
    try {
      const p = pageFrom(req, limit);
      sendPage(res, p, await fn(req, p));
    } catch (error: any) {
      fail(req, res, error);
    }
  };

const id = (req: Request) => String(req.params.id);

/* My account (everyone on the team) */
router.get('/me', handle(req => team.myAccount(req.user!.user_id, req.user!.sid)));
router.post('/me/password', handle(req => team.changeMyPassword(req, req.body ?? {}), 'Password updated'));
router.post('/me/sessions/sign-out-others', handle(req => team.signOutOtherDevices(req), 'Other devices signed out'));
router.delete('/me/sessions/:id', handle(req => team.endSession(req, req.user!.user_id, id(req)), 'Signed out'));
router.post('/me/backup-codes', handle(req => team.newBackupCodes(req, req.body?.password), 'New backup codes made'));

/* Team */
router.get('/team', handle(() => team.teamOverview()));
router.get('/team/invites/preview', handle(req => team.invitePreview(req, req.query.role_id)));
router.post('/team/invites', handle(req => team.createInvite(req, req.body ?? {}), 'Invite sent'));
router.post('/team/invites/:id/resend', handle(req => team.resendInvite(req, id(req)), 'Invite sent again'));
router.delete('/team/invites/:id', handle(req => team.cancelInvite(req, id(req)), 'Invite cancelled'));
router.get('/team/:id', handle(req => team.memberDetail(id(req))));
router.get('/team/:id/activity', paged(20, (req, p) => team.memberActivity(id(req), p)));
router.get('/team/:id/sign-ins', handle(req => team.memberSessions(id(req))));
router.get('/team/:id/sign-ins/history', paged(10, (req, p) => team.memberSignInHistory(id(req), p)));
router.put('/team/:id/role', handle(req => team.changeMemberRole(req, id(req), req.body?.role_id), 'Role changed'));
router.post('/team/:id/suspend', handle(req => team.suspendMember(req, id(req), req.body?.reason), 'Suspended'));
router.post('/team/:id/reactivate', handle(req => team.reactivateMember(req, id(req)), 'Reactivated'));
router.post('/team/:id/sign-out-everywhere', handle(req => team.signOutEverywhere(req, id(req)), 'Signed out everywhere'));
router.post('/team/:id/reset-two-step', handle(req => team.resetTwoStep(req, id(req)), '2-step sign-in reset'));
router.delete('/team/:id/sessions/:sid', handle(req => team.endSession(req, id(req), String(req.params.sid)), 'Signed out'));
router.delete('/team/:id', handle(req => team.removeMember(req, id(req)), 'Removed from the team'));

/* Roles & permissions */
router.get('/roles', handle(() => team.listRoles()));
router.post('/roles', handle(req => team.createRole(req, req.body ?? {}), 'Role created'));
router.patch('/roles/:id', handle(req => team.updateRole(req, id(req), req.body ?? {}), 'Role saved'));
router.delete('/roles/:id', handle(req => team.deleteRole(req, id(req)), 'Role deleted'));

/* Approvals waiting for a second admin */
router.get('/approvals', handle(() => team.pendingApprovals()));

export default router;
