/**
 * Admin team emails (owner's email board). Pure, like buyer.ts. Footer: "on the admin team".
 * Password reset and new sign-in for admins are buyer.ts's templates with `team: true`.
 */
import { RenderedEmail, bullets, button, lagosDateTime, naira, note, p, plural, renderEmail, small, table, when, whenInline } from './kit';
import { links } from './links';

export interface TeamInviteInput {
  inviter: string;
  /** Their name if the inviter typed one ("Musa"). */
  name?: string | null;
  role: string;
  /** What the role can do, in plain words. */
  can: string[];
  link: string;
  hours: number;
  email?: string | null;
  expiresAt?: Date | null;
}

export const teamInviteEmail = (i: TeamInviteInput): RenderedEmail =>
  renderEmail({
    subject: `${i.inviter} invited you to Gadgets Bidding Admin`,
    preheader: `You've been added as ${i.role}. Set up your account within ${i.hours} hours.`,
    label: 'Team',
    icon: { name: 'idcard', tone: 'violet' },
    heading: `Hi ${i.name?.split(' ')[0] || 'there'}, you're invited`,
    body: [
      p(
        `**${i.inviter}** added you to the Gadgets Bidding backoffice as **${i.role}**.${i.can.length ? ` As ${i.role} you can:` : ''}`,
        i.can.length ? 12 : 20
      ),
      i.can.length ? bullets(i.can) : null,
      button('Accept invite', i.link),
      table([
        i.email ? ['Your work email', i.email] : null,
        ['Role', i.role],
        ['Link works until', i.expiresAt ? lagosDateTime(i.expiresAt) : `${i.hours} hours after this email`],
      ]),
      note("You'll create a password and set up 2-step sign-in with an authenticator app. It takes about 3 minutes.", 'grey'),
      small(
        `Weren't expecting this? Ignore it — nothing happens unless you accept. The link only works${i.email ? ` for ${i.email}` : ' for this email address'}.`
      ),
    ],
    footer: { kind: 'team' },
  });

export interface RoleChangedInput {
  by: string;
  from: string | null;
  to: string;
  canNow: string[];
  canNoLonger: string[];
  at: Date;
}

export const roleChangedEmail = (i: RoleChangedInput): RenderedEmail =>
  renderEmail({
    subject: `Your role is now ${i.to}`,
    preheader: `${i.by} changed your role${i.from ? ` from ${i.from}` : ''}. Your access has already changed.`,
    label: 'Team',
    icon: { name: 'idcard', tone: 'violet' },
    heading: 'Your role has changed',
    body: [
      p(`**${i.by}** changed your role${i.from ? ` from ${i.from}` : ''} to **${i.to}**. Your access has already changed.`, 16),
      table([
        i.canNow.length ? ['You can now', i.canNow.join(', ')] : null,
        i.canNoLonger.length ? ['You can no longer', i.canNoLonger.join(', ')] : null,
        ['Changed on', lagosDateTime(i.at)],
      ]),
      button('Open the backoffice', links.admin('/')),
      small(`Think this is a mistake? Talk to ${i.by} or any Super admin.`),
    ],
    footer: { kind: 'team' },
  });

export const teamTwoStepResetEmail = (i: { by: string; at: Date }): RenderedEmail =>
  renderEmail({
    subject: 'Your 2-step sign-in was reset',
    preheader: `${i.by} reset it. Set it up again next time you sign in.`,
    label: 'Security',
    icon: { name: 'shield', tone: 'blue' },
    heading: 'Your 2-step sign-in was reset',
    body: [
      p(`**${i.by}** reset your 2-step sign-in on ${lagosDateTime(i.at)}.`, 16),
      bullets([
        'Your old authenticator codes and backup codes no longer work',
        "You've been signed out of every device",
        'Money pages stay closed until you set it up again in My account',
      ]),
      button('Sign in and set it up', links.admin('/settings/account')),
      note("**Didn't ask for this?** Tell a Super admin straight away — someone may be trying to get into your account.", 'red'),
    ],
    footer: { kind: 'team' },
  });

export const teamSuspendedEmail = (i: { by: string; at: Date; email: string; reason: string }): RenderedEmail =>
  renderEmail({
    subject: 'Your access to Gadgets Bidding Admin has been suspended',
    preheader: "You've been signed out. Contact a Super admin if you have questions.",
    label: 'Team',
    icon: { name: 'shield', tone: 'red' },
    heading: 'Your access is suspended',
    body: [
      p(`**${i.by}** suspended your backoffice account on ${lagosDateTime(i.at)}. You've been signed out of every device.`, 16),
      table([
        ['Account', i.email],
        ['Why', i.reason],
        ['What it means', "You can't sign in to the backoffice"],
        ['Your past work', 'Kept in the audit log'],
      ]),
      p('If you think this is a mistake, speak to your manager or any Super admin.'),
      small("This email doesn't affect any personal buyer account you might have on Gadgets Bidding."),
    ],
    footer: { kind: 'team' },
  });

export interface PayoutRunInput {
  createdBy: string;
  createdByRole: string;
  payouts: number;
  flagged: { name: string; why: string }[];
  total: number;
  /** Runs over this need a second admin. */
  threshold: number;
  sendAt: Date;
  now?: Date;
}

/** No sender yet: the 6 pm run is automatic and has no approval step (see the hand-over). */
export const payoutRunApprovalEmail = (i: PayoutRunInput): RenderedEmail =>
  renderEmail({
    subject: `${i.createdBy} needs your approval: payout run ${naira(i.total)}`,
    preheader: `${plural(i.payouts, 'payout')} for the ${whenInline(i.sendAt, i.now)} run. It won't go out until a second admin approves.`,
    label: 'Approval',
    icon: { name: 'wallet', tone: 'violet' },
    heading: 'A payout run needs your approval',
    body: [
      p(
        `**${i.createdBy}** (${i.createdByRole}) created the ${whenInline(i.sendAt, i.now)} run. Runs over ${naira(i.threshold)} need a second admin.`,
        16
      ),
      table([
        ['Payouts', i.flagged.length ? `${i.payouts - i.flagged.length} of ${i.payouts} · ${i.flagged.length} flagged and left out` : String(i.payouts)],
        ['Total', naira(i.total), { strong: true }],
        ...i.flagged.map(f => ['Flagged', `${f.name} · ${f.why}`] as [string, string]),
        ['Send by', when(i.sendAt, i.now)],
      ]),
      button('Review the run', links.admin('/payout-runs')),
      small('Approve or send it back from the backoffice. We never ask you to approve by replying to an email.'),
    ],
    footer: { kind: 'team' },
  });
