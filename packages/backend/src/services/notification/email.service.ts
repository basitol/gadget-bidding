import { Resend } from 'resend';
import config from '../../config';
import logger from '../../utils/logger';
import { RenderedEmail } from './emails/layout';
import * as buyer from './emails/buyer';
import * as seller from './emails/seller';
import * as admin from './emails/admin';
import type { CodePurpose } from './emails/buyer';

export type { CodePurpose };

interface SendEmailParams {
  to: string;
  subject: string;
  html: string;
  /** Plain-text version (every template has one). */
  text?: string;
  /** One-click unsubscribe (bid alerts): sets List-Unsubscribe and List-Unsubscribe-Post. */
  unsubscribeUrl?: string;
}

let resendClient: Resend | null = null;

function getResend(): Resend | null {
  if (!config.email.resendApiKey) {
    return null;
  }
  if (!resendClient) {
    resendClient = new Resend(config.email.resendApiKey);
  }
  return resendClient;
}

/**
 * Send email via Resend
 */
export const sendEmail = async ({ to, subject, html, text, unsubscribeUrl }: SendEmailParams): Promise<boolean> => {
  const resend = getResend();
  if (!resend) {
    logger.warn('RESEND_API_KEY is not set; skipping email send');
    return false;
  }

  try {
    const { data, error } = await resend.emails.send({
      from: config.email.from,
      to,
      subject,
      html,
      ...(text ? { text } : {}),
      ...(config.email.replyTo ? { replyTo: config.email.replyTo } : {}),
      ...(unsubscribeUrl
        ? { headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
        : {}),
    });

    if (error) {
      logger.error('Failed to send email:', error);
      return false;
    }

    if (data?.id) {
      logger.info(`Email sent successfully to ${to} (${subject})`);
      return true;
    }

    logger.error('Failed to send email: no message id returned');
    return false;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Error sending email:', message);
    return false;
  }
};

/** Send any rendered template (HTML + plain text, and the unsubscribe headers when it has them). */
export const sendRendered = (to: string, e: RenderedEmail) =>
  sendEmail({ to, subject: e.subject, html: e.html, text: e.text, unsubscribeUrl: e.unsubscribeUrl });

/**
 * A 6-digit code by email. `purpose` picks the words ("Confirm your email", "Your sign-in code",
 * "Confirm it's you"…); every code expires after OTP_EXPIRY_MINUTES.
 */
export const sendOTPEmail = async (email: string, otp: string, purpose: CodePurpose = 'code'): Promise<boolean> =>
  sendRendered(email, buyer.codeEmail({ code: otp, minutes: config.otpExpiryMinutes, purpose }));

/* ---------------- Account and security ---------------- */

export interface OrderReceipt {
  firstName?: string | null;
  orderId?: string | null;
  orderNumber: string;
  itemTitle: string;
  itemAmount: number;
  boughtNow?: boolean;
  deliveryFee: number;
  deliveryMethod: 'delivery' | 'pickup';
  total: number;
  paidWith: string | null;
  paidAt: Date | null;
  reference?: string | null;
}

/** "Email me a receipt" from the order page. */
export const sendOrderReceiptEmail = async (to: string, r: OrderReceipt): Promise<boolean> =>
  sendRendered(to, buyer.receiptEmail(r));

/** Password reset: a 6-digit code (the app and the admin sign-in page both take a code, not a link). */
export const sendPasswordResetEmail = async (to: string, otp: string, opts: { team?: boolean } = {}): Promise<boolean> =>
  sendRendered(to, buyer.passwordResetEmail({ email: to, code: otp, minutes: config.otpExpiryMinutes, team: opts.team }));

/**
 * Someone tried to sign up with an email (or register a number) that already has an account. The
 * sign-up screen can't say so (anyone could probe for accounts), so the account's inbox is told.
 */
export const sendAccountExistsEmail = async (to: string): Promise<boolean> => sendRendered(to, buyer.accountExistsEmail());

/** Our team turned off a seller's 2-step sign-in (they lost their phone and backup codes). */
export const sendTwoStepResetEmail = async (to: string, i: { firstName: string; resumesOn: string }): Promise<boolean> =>
  sendRendered(to, seller.sellerTwoStepResetEmail(i));

/** Our team deleted the account after the person asked (by email). Sent to the old address. */
export const sendAccountDeletedEmail = async (to: string, i: { firstName: string }): Promise<boolean> =>
  sendRendered(to, buyer.accountDeletedEmail(i));

/* ---------------- Store staff invite ---------------- */

export interface StaffInvite {
  /** As the owner typed it: "Ifeoma Okeke". */
  staffName: string;
  business: string;
  ownerName: string | null;
  /** The email they'll sign in with (this one). */
  email: string;
  /** The 6-digit code hub staff check, with their ID. */
  pickupCode: string;
  /** "your NIN slip" */
  idPhrase: string;
}

export const sendStaffInviteEmail = async (to: string, i: StaffInvite): Promise<boolean> =>
  sendRendered(to, seller.storeStaffInviteEmail(i));

/* ---------------- Account restrictions (Users › Suspend / Pause listings / Restore) ---------------- */

/** An email built but not sent: the team sees it in the sheet ("See full email") before confirming. */
export type BuiltEmail = { subject: string; html: string; text: string; summary: string };

const built = (e: RenderedEmail, summary: string): BuiltEmail => ({ subject: e.subject, html: e.html, text: e.text, summary });

export const buildSuspendedEmail = (i: { firstName: string; why: string; until: string }): BuiltEmail =>
  built(buyer.suspendedEmail(i), `Why: ${i.why} Until: ${i.until}. Reply to this email to appeal.`);

export const buildListingsPausedEmail = (i: {
  name: string;
  why: string;
  until: string;
  closeStore: boolean;
  liveAuctions: number;
}): BuiltEmail => built(seller.listingsPausedEmail(i), `Why: ${i.why} Until: ${i.until}. Reply to this email to appeal.`);

export const buildRestoredEmail = (i: {
  firstName: string;
  seller: boolean;
  reason: 'served' | 'mistake' | 'appeal' | 'expired';
}): BuiltEmail => {
  const e = i.seller ? seller.listingsBackEmail(i) : buyer.backEmail(i);
  return built(e, e.preheader);
};

export const sendBuiltEmail = (to: string, e: BuiltEmail) => sendEmail({ to, subject: e.subject, html: e.html, text: e.text });

/* ---------------- Admin team (Settings › Team) ---------------- */

/**
 * "Abdulbasit invited you to Gadgets Bidding Admin". The dashboard shows this in Invite › Email preview
 * (with "#" for the link) before it's sent.
 */
export const buildTeamInviteEmail = (i: admin.TeamInviteInput): BuiltEmail => {
  const e = admin.teamInviteEmail(i);
  return built(e, `${i.inviter} added you as ${i.role}. You'll set a password and 2-step sign-in, then you're in.`);
};

export const sendTeamRoleChangedEmail = (to: string, i: admin.RoleChangedInput) => sendRendered(to, admin.roleChangedEmail(i));
export const sendTeamTwoStepResetEmail = (to: string, i: { by: string; at: Date }) => sendRendered(to, admin.teamTwoStepResetEmail(i));
export const sendTeamSuspendedEmail = (to: string, i: { by: string; at: Date; email: string; reason: string }) =>
  sendRendered(to, admin.teamSuspendedEmail(i));
