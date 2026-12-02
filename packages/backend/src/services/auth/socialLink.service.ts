import prisma from '../../config/prisma';
import type { SocialProvider } from '@gadget-bidding/shared';
import logger from '../../utils/logger';
import * as socialAuth from './socialAuth.service';
import { requireReauth, type ReauthProof } from './reauth.service';
import { recordAuditEventSafe } from '../audit/audit.service';

/**
 * Settings › Password & security › Google / Apple: link a sign-in method while signed in.
 *
 * Google/Apple sign-in only joins an existing account by email when both sides have verified it
 * (auth.service socialLogin). Everyone else signs in with the password and links here. Linking adds
 * a way into the account, so it needs "Confirm it's you" (password plus the 2-step code when it's on),
 * like changing the email.
 */

export class SocialLinkError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code?: string
  ) {
    super(message);
  }
}

const name = (p: SocialProvider) => (p === 'apple' ? 'Apple' : 'Google');

export type LinkedAccount = { provider: SocialProvider; email: string | null; linked_at: string | null };

/** GET /me/social-accounts */
export const listLinkedAccounts = async (userId: string): Promise<{ accounts: LinkedAccount[] }> => {
  const rows = await prisma.socialAccount.findMany({
    where: { userId },
    select: { provider: true, email: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  return {
    accounts: rows.map(r => ({
      provider: r.provider as SocialProvider,
      email: r.email,
      linked_at: r.createdAt?.toISOString() ?? null,
    })),
  };
};

/** POST /me/social-accounts { provider, id_token, reauth_token } */
export const linkSocialAccount = async (
  userId: string,
  input: { provider?: unknown; id_token?: unknown },
  reauth: ReauthProof,
  req?: Parameters<typeof recordAuditEventSafe>[0]['req']
): Promise<{ accounts: LinkedAccount[] }> => {
  const provider = input.provider === 'apple' ? 'apple' : input.provider === 'google' ? 'google' : null;
  if (!provider) throw new SocialLinkError('Choose Google or Apple.');
  if (typeof input.id_token !== 'string' || !input.id_token) throw new SocialLinkError(`${name(provider)} didn't sign you in. Try again.`);
  await requireReauth(userId, reauth);

  let identity: socialAuth.SocialIdentity;
  try {
    identity =
      provider === 'apple'
        ? await socialAuth.verifyAppleIdToken(input.id_token)
        : await socialAuth.verifyGoogleIdToken(input.id_token);
  } catch (error) {
    if (error instanceof socialAuth.SocialSignInUnavailableError) throw new SocialLinkError(error.message, 503);
    logger.warn(`Linking ${provider} failed: ${(error as Error).message}`);
    throw new SocialLinkError(`We couldn't check that ${name(provider)} account. Try again.`);
  }

  const taken = await prisma.socialAccount.findUnique({
    where: { provider_providerUserId: { provider, providerUserId: identity.providerUserId } },
    select: { userId: true },
  });
  if (taken?.userId === userId) return listLinkedAccounts(userId);
  if (taken) {
    throw new SocialLinkError(`That ${name(provider)} account is already linked to another Gadgets Bidding account.`, 409, 'LINKED_ELSEWHERE');
  }
  const already = await prisma.socialAccount.findFirst({ where: { userId, provider }, select: { id: true } });
  if (already) {
    throw new SocialLinkError(`Your account is already linked to a ${name(provider)} account.`, 409, 'ALREADY_LINKED');
  }

  try {
    await prisma.socialAccount.create({
      data: {
        userId,
        provider,
        providerUserId: identity.providerUserId,
        email: identity.emailVerified ? identity.email ?? null : null,
      },
    });
  } catch (error: any) {
    // Linked at the same moment elsewhere.
    if (error?.code === 'P2002') {
      throw new SocialLinkError(`That ${name(provider)} account is already linked to another Gadgets Bidding account.`, 409, 'LINKED_ELSEWHERE');
    }
    throw error;
  }
  recordAuditEventSafe({ req, userId, action: 'social_account_linked', resourceType: 'user', resourceId: userId, changes: { provider } });
  logger.info(`${name(provider)} linked to user ${userId}`);
  return listLinkedAccounts(userId);
};
