import { Request } from 'express';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { recordAuditEvent } from '../audit/audit.service';
import { accountDeletionBlocker, eraseAccount } from '../auth/auth.service';
import { ReauthError, requireReauth } from '../auth/reauth.service';
import { sendAccountDeletedEmail } from '../notification/email.service';
import { PeopleError } from './people.service';

/**
 * Users › Delete account (owner, 2026-12-02): someone asked us to delete their account without the
 * app (the website's /delete-account/ page says to email support from the account's email). Super
 * admin only (permissions.ts), after "Confirm it's you" for the admin doing it, with a note of how
 * they asked. Same checks and wipe as Delete my account in the app (auth.service). We email the old
 * address once it's done. Audited as `account_deleted` with `by: 'team'`.
 */

export const DELETE_REASON_MIN = 10;

export const adminDeleteAccount = async (req: Request, userId: string) => {
  // permissions.ts already lets only a Super admin reach this; checked again in case the map changes.
  if (!req.admin?.is_super) throw new PeopleError('Only a Super admin can do this.', 403);
  const body = req.body ?? {};
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < DELETE_REASON_MIN) {
    throw new PeopleError('Say how they asked (at least 10 characters).');
  }
  try {
    await requireReauth(req.user!.user_id, { token: body.reauth_token, sid: req.user?.sid }, 'Reload the page to do this.');
  } catch (error) {
    if (error instanceof ReauthError) throw new PeopleError(error.message, 400);
    throw error;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      email: true,
      fullName: true,
      deletedAt: true,
      wallet: { select: { balance: true } },
    },
  });
  if (!user) throw new PeopleError('We can’t find that account.', 404);
  if (user.deletedAt) throw new PeopleError('This account is already deleted.');
  // Team accounts leave through Settings › Team; store staff through their store's owner.
  if (user.role !== 'bidder' && user.role !== 'seller') {
    throw new PeopleError('Only buyer and seller accounts can be deleted here.');
  }

  const blocker = await accountDeletionBlocker(user.id, Number(user.wallet?.balance ?? 0));
  if (blocker) throw new PeopleError(`We can’t delete it yet. ${blocker.they}`, 409);

  const erased = await eraseAccount(user.id);
  await recordAuditEvent({
    req,
    action: 'account_deleted',
    resourceType: 'user',
    resourceId: user.id,
    changes: { by: 'team', role: user.role, reason, ...erased } as never,
  }).catch(err => logger.error('Failed to record account_deleted:', err));

  if (user.email) {
    const firstName = (user.fullName || '').trim().split(/\s+/)[0] || 'there';
    sendAccountDeletedEmail(user.email, { firstName }).catch(err =>
      logger.error('Failed to email the person about their deleted account:', err)
    );
  }
  logger.info(`Account ${user.id} deleted by admin ${req.user!.user_id}`);
  return { deleted: true, emailed: !!user.email };
};
