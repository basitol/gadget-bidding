/**
 * The first admin on a new database (go-live): makes a Super admin invite and prints its link.
 * The owner opens it and sets a password, an authenticator app and backup codes, like any invite.
 * After that, everyone else is invited from the admin site (Settings › Team).
 *
 *   BOOTSTRAP_ADMIN_EMAIL=you@gadgetsbidding.com BOOTSTRAP_ADMIN_NAME="Your Name" \
 *     DATABASE_URL=<the live database> pnpm --filter @gadget-bidding/backend bootstrap:admin
 *
 * Refuses once an active Super admin exists. The link is a secret: open it yourself, don't share it.
 * It works for TEAM_INVITE_HOURS (72 hours).
 */
import 'dotenv/config';
import crypto from 'crypto';
import prisma, { disconnectDatabase } from '../config/prisma';
import config from '../config';
import { TEAM_INVITE_HOURS } from '@gadget-bidding/shared';

const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

(async () => {
  const email = (process.env.BOOTSTRAP_ADMIN_EMAIL ?? '').trim().toLowerCase();
  const fullName = (process.env.BOOTSTRAP_ADMIN_NAME ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fail('Set BOOTSTRAP_ADMIN_EMAIL to your email.');
  if (fullName.length < 2) fail('Set BOOTSTRAP_ADMIN_NAME to your full name.');

  const supers = await prisma.user.count({
    where: { role: 'admin', isActive: true, deletedAt: null, teamRemovedAt: null, adminRole: { isSuper: true } },
  });
  if (supers > 0) fail('There is already a Super admin. Invite people from the admin site (Settings › Team).');

  const existing = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' }, deletedAt: null },
    select: { role: true },
  });
  if (existing && existing.role !== 'admin') fail('That email belongs to a buyer or seller account. Use another email.');

  const role = await prisma.adminRole.findFirst({ where: { isSuper: true }, select: { id: true } });
  if (!role) fail('No Super admin role in this database. Run the migrations first (prisma migrate deploy).');

  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + TEAM_INVITE_HOURS * 3_600_000);
  await prisma.$transaction(async tx => {
    await tx.adminInvite.updateMany({
      where: { email: { equals: email, mode: 'insensitive' }, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.adminInvite.create({ data: { email, fullName, roleId: role!.id, tokenHash, invitedBy: null, expiresAt } });
  });

  const link = `${config.frontendUrl.replace(/\/+$/, '')}/invite/${token}`;
  console.log(`Super admin invite for ${email}, valid until ${expiresAt.toISOString()}.`);
  console.log('Open this link yourself (it is a secret; do not share it):');
  console.log(link);
  await disconnectDatabase();
  process.exit(0);
})().catch(async e => {
  console.error(e instanceof Error ? e.message : e);
  await disconnectDatabase().catch(() => undefined);
  process.exit(1);
});
