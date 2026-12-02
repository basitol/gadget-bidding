import { Request } from 'express';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { recordAuditEvent } from '../audit/audit.service';
import { sendTwoStepResetEmail } from '../notification/email.service';
import { clearBackupCodes } from '../auth/backupCodes';
import { forgetTrustedDevices } from '../auth/trustedDevices';
import { ReauthError, requireReauth } from '../auth/reauth.service';
import { firstPayoutFrom, lagosShortDate } from '../seller/payoutSchedule';
import { PeopleError } from './people.service';

/**
 * Users › Sellers › Reset 2-step (owner, 2026-12-02): a seller who lost their phone AND their backup
 * codes. Super admin only (permissions.ts), after "Confirm it's you" for the admin doing it.
 *
 * 2-step goes off (authenticator key, texted number, backup codes and trusted phones gone), every
 * session is signed out, the seller is emailed, and payouts pause for 72 hours (or stay paused longer
 * if they already were), like a payout account change: if someone else talked us into this, the money
 * doesn't follow. Audited as `seller_two_step_reset`.
 */

export const SELLER_RESET_PAYOUT_HOLD_HOURS = 72;

const HOUR = 3_600_000;

export const resetSellerTwoStep = async (req: Request, sellerId: string) => {
  // permissions.ts already lets only a Super admin reach this; checked again in case the map changes.
  if (!req.admin?.is_super) throw new PeopleError('Only a Super admin can do this.', 403);
  try {
    await requireReauth(
      req.user!.user_id,
      { token: (req.body ?? {}).reauth_token, sid: req.user?.sid },
      'Reload the page to change this.'
    );
  } catch (error) {
    if (error instanceof ReauthError) throw new PeopleError(error.message, 400);
    throw error;
  }

  const seller = await prisma.user.findFirst({
    where: { id: sellerId, role: 'seller', deletedAt: null },
    select: {
      id: true,
      email: true,
      fullName: true,
      businessName: true,
      twoFactorEnabled: true,
      twoFactorMethod: true,
      payoutsPausedUntil: true,
      sellerApplication: { select: { ownerName: true, businessName: true } },
    },
  });
  if (!seller) throw new PeopleError('We can’t find that seller.', 404);
  const name = seller.sellerApplication?.businessName || seller.businessName || seller.fullName || 'This seller';
  if (!seller.twoFactorEnabled) throw new PeopleError(`${name} doesn’t have 2-step sign-in on.`);

  const now = new Date();
  const hold = new Date(now.getTime() + SELLER_RESET_PAYOUT_HOLD_HOURS * HOUR);
  // Never shortens a longer pause already in place (a recent payout account change).
  const pausedUntil = seller.payoutsPausedUntil && seller.payoutsPausedUntil > hold ? seller.payoutsPausedUntil : hold;

  const signedOut = await prisma.$transaction(async tx => {
    await tx.user.update({
      where: { id: seller.id },
      data: {
        twoFactorEnabled: false,
        twoFactorMethod: null,
        totpSecret: null,
        twoFactorPhone: null,
        twoFactorEnabledAt: null,
        payoutsPausedUntil: pausedUntil,
      },
    });
    await forgetTrustedDevices(seller.id, tx);
    await clearBackupCodes(seller.id, tx);
    // Sign-in, "Confirm it's you" and set-up checks started under the old 2-step die with it.
    await tx.userVerification.deleteMany({
      where: {
        userId: seller.id,
        OR: [
          { target: 'login' },
          { target: { startsWith: 'login|' } },
          { target: { startsWith: 'reauth|' } },
          { target: 'two_factor_app_setup' },
          { target: { startsWith: 'two_factor_setup|' } },
        ],
      },
    });
    const r = await tx.refreshToken.updateMany({ where: { userId: seller.id, isRevoked: false }, data: { isRevoked: true } });
    return r.count;
  });

  const resumesAt = firstPayoutFrom(pausedUntil);
  await recordAuditEvent({
    req,
    action: 'seller_two_step_reset',
    resourceType: 'user',
    resourceId: seller.id,
    changes: {
      method: seller.twoFactorMethod ?? 'email',
      sessions_signed_out: signedOut,
      payouts_paused_until: pausedUntil.toISOString(),
    } as never,
  }).catch(err => logger.error('Failed to record seller_two_step_reset:', err));

  if (seller.email) {
    const firstName = (seller.sellerApplication?.ownerName || seller.fullName || '').trim().split(/\s+/)[0] || 'there';
    sendTwoStepResetEmail(seller.email, { firstName, resumesOn: lagosShortDate(resumesAt) }).catch(err =>
      logger.error('Failed to email the seller about their 2-step reset:', err)
    );
  }
  logger.info(`Seller 2-step reset by admin ${req.user!.user_id} for ${seller.id}`);

  return {
    two_step_enabled: false,
    signed_out: signedOut,
    payouts_paused_until: pausedUntil.toISOString(),
    payouts_resume_at: resumesAt.toISOString(),
  };
};
