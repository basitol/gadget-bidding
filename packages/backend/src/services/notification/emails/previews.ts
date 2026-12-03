/**
 * Every email with sample data, for the preview script (src/scripts/email-previews.ts) and the
 * render tests. Sample values follow the real rules (GB- order numbers, tiered fees, 12-hour
 * second-chance offers, 7 free days at the hub…). Nothing here is sent or shown to users.
 */
import { platformFeeFor } from '@gadget-bidding/shared';
import { RenderedEmail } from './layout';
import * as buyer from './buyer';
import * as seller from './seller';
import * as admin from './admin';
import { genericAlertEmail } from './generic';
import { links } from './links';

/** 2:14 pm in Lagos, Thursday Nov 26, 2026. */
export const PREVIEW_NOW = new Date('2026-11-26T13:14:00Z');
const at = (iso: string) => new Date(iso);
/** Cloudinary's public demo photo. Laptop previews show the card without a photo (listings off Cloudinary look like that). */
const PHOTO = 'https://res.cloudinary.com/demo/image/upload/smartphone.jpg';
const LAPTOP = null;
const UNSUB = 'https://api.gadgetsbidding.com/email/unsubscribe?u=00000000-0000-4000-8000-000000000000&t=preview';
const now = PREVIEW_NOW;

export interface Preview {
  /** File name: buyer-01-confirm-email */
  name: string;
  group: 'Buyer' | 'Seller' | 'Admin' | 'Other';
  /** Where it's sent from, or "Not wired" (see the hand-over). */
  sentFrom: string;
  render: () => RenderedEmail;
}

const iphone = { title: 'iPhone 15 Pro · 256 GB', imageUrl: PHOTO };

export const PREVIEWS: Preview[] = [
  /* ---------------- Buyer ---------------- */
  {
    name: 'buyer-01-confirm-email',
    group: 'Buyer',
    sentFrom: 'Sign-up code (auth.service issueSignupCode)',
    render: () => buyer.codeEmail({ code: '482913', minutes: 10, purpose: 'signup' }),
  },
  {
    name: 'buyer-02-outbid',
    group: 'Buyer',
    sentFrom: 'outbid alert (notifyOutbidForAuction)',
    render: () =>
      buyer.outbidEmail({
        ...iphone,
        auctionId: 'a1b2c3d4-0000-4000-8000-000000000001',
        condition: 'Grade A',
        endsAt: at('2026-11-26T13:38:00Z'),
        yourBid: 850_000,
        highestBid: 865_000,
        nextBid: 870_000,
        unsubscribeUrl: UNSUB,
        now,
      }),
  },
  {
    name: 'buyer-03-you-won',
    group: 'Buyer',
    sentFrom: 'auction_won alert (auction job)',
    render: () =>
      buyer.wonEmail({
        ...iphone,
        orderNumber: 'GB-MX60KXGQ-EBF7',
        winningBid: 865_000,
        deliveryFee: 3_500,
        payBy: at('2026-11-27T20:12:00Z'),
        unpaid: 'next_bidder',
        now,
      }),
  },
  {
    name: 'buyer-04-payment-received',
    group: 'Buyer',
    sentFrom: 'payment_received alert (card, transfer, USSD, wallet) and "Email me a receipt"',
    render: () =>
      buyer.receiptEmail({
        firstName: 'Abdulbasit',
        orderNumber: 'GB-MX60KXGQ-EBF7',
        itemTitle: 'iPhone 15 Pro · 256 GB',
        itemAmount: 865_000,
        deliveryFee: 3_500,
        deliveryMethod: 'delivery',
        total: 868_500,
        paidWith: 'Visa ending 4242 via Paystack',
        paidAt: now,
        reference: 'GB-T-7Q4M2K9XWP',
      }),
  },
  {
    name: 'buyer-05-case-full-refund',
    group: 'Buyer',
    sentFrom: 'dispute_updated alert, kind refund_decided (case.service applyDecision)',
    render: () =>
      buyer.caseRefundEmail({
        title: 'Galaxy S23',
        imageUrl: PHOTO,
        caseLabel: 'D-118',
        orderNumber: 'GB-MW91TQ2A-3KD8',
        reportedAt: at('2026-11-26T09:00:00Z'),
        amount: 540_000,
        refund: { card: 'Visa ending 4242' },
        finding: "a hairline crack on the top-left of the screen, which the listing didn't mention.",
        returnDays: 5,
      }),
  },
  {
    name: 'buyer-06-one-hour-not-winning',
    group: 'Buyer',
    sentFrom: 'auction_ending_soon alert, 1-hour stage, bidders not winning only',
    render: () =>
      buyer.endingNotWinningEmail({
        ...iphone,
        auctionId: 'a1b2c3d4-0000-4000-8000-000000000001',
        highestBid: 865_000,
        bidCount: 24,
        yourTopBid: 845_000,
        nextBid: 870_000,
        endsAt: at('2026-11-26T20:00:00Z'),
        extendMinutes: 2,
        unsubscribeUrl: UNSUB,
        now,
      }),
  },
  {
    name: 'buyer-07-daily-bids',
    group: 'Buyer',
    sentFrom: 'Not wired: no daily summary job exists',
    render: () =>
      buyer.dailyBidsEmail({
        bids: [
          { title: 'MacBook Air M2', amount: 905_000, endsAt: at('2026-11-27T20:00:00Z'), winning: true },
          { title: 'AirPods Max', amount: 382_000, endsAt: at('2026-11-28T19:00:00Z'), winning: true },
          { title: 'Galaxy S24 Ultra', amount: 1_020_000, endsAt: at('2026-11-26T16:14:00Z'), winning: false },
        ],
        unsubscribeUrl: UNSUB,
        now,
      }),
  },
  {
    name: 'buyer-08-hours-left-to-pay',
    group: 'Buyer',
    sentFrom: 'payment_reminder alert (12 h and 2 h before the deadline)',
    render: () =>
      buyer.payReminderEmail({
        ...iphone,
        orderNumber: 'GB-MX60KXGQ-EBF7',
        winningBid: 865_000,
        deliveryFee: 3_500,
        total: 868_500,
        payBy: at('2026-11-26T20:00:00Z'),
        unpaid: 'next_bidder',
        now: at('2026-11-26T14:00:00Z'),
      }),
  },
  {
    name: 'buyer-09-second-chance',
    group: 'Buyer',
    sentFrom: 'auction_won alert with secondChance (order.service reassignToNextBidder)',
    render: () => buyer.secondChanceEmail({ ...iphone, yourBid: 845_000, offerEndsAt: at('2026-11-27T01:14:00Z'), now }),
  },
  {
    name: 'buyer-10-on-the-way',
    group: 'Buyer',
    sentFrom: 'order_shipped alert (hub desk: rider job out)',
    render: () =>
      buyer.onTheWayEmail({
        title: 'MacBook Air M2',
        imageUrl: LAPTOP,
        orderNumber: 'GB-MV22LP0C-9QZ1',
        checksPassed: 7,
        arriving: 'Today · 2:00–4:00 pm',
        address: '12 Oduduwa Crescent, Ikeja GRA',
      }),
  },
  {
    name: 'buyer-11-is-everything-right',
    group: 'Buyer',
    sentFrom: 'order_delivered alert, action confirm_delivery',
    render: () =>
      buyer.deliveredConfirmEmail({
        title: 'MacBook Air M2',
        imageUrl: LAPTOP,
        orderNumber: 'GB-MV22LP0C-9QZ1',
        deliveredAt: at('2026-11-26T14:12:00Z'),
        now: at('2026-11-26T14:20:00Z'),
      }),
  },
  {
    name: 'buyer-12-refund-on-its-way',
    group: 'Buyer',
    sentFrom: 'refund alerts: case return received, failed hub check, card refund on cancel',
    render: () =>
      buyer.refundSentEmail({
        title: 'MacBook Air M1',
        amount: 610_000,
        refund: { card: 'Visa ending 4242' },
        reference: 'PSR-8F2K1Q',
        why: 'after reviewing case D-115',
      }),
  },
  {
    name: 'buyer-13-reset-password',
    group: 'Buyer',
    sentFrom: 'Password reset (auth.service startPasswordReset)',
    render: () => buyer.passwordResetEmail({ email: 'you@example.com', code: '305118', minutes: 10 }),
  },
  {
    name: 'buyer-14-new-sign-in',
    group: 'Buyer',
    sentFrom: 'Not wired: no new-device sign-in alert exists',
    render: () => buyer.newSignInEmail({ device: 'iPhone 14 · app 2.4.0', where: 'Lagos · approx.', at: at('2026-11-27T07:14:00Z') }),
  },
  {
    name: 'buyer-15-bidding-paused',
    group: 'Buyer',
    sentFrom: 'bid_defaulted alert on the 3rd miss in 90 days (order.service expirePendingOrders)',
    render: () =>
      buyer.biddingPausedEmail({
        missedOrders: ['GB-MQ7A1B2C-77D1', 'GB-MR0D3E4F-9A20', 'GB-MS5G6H7J-C3E4'],
        pausedUntil: at('2026-12-26T13:14:00Z'),
        feesDue: 15_000,
      }),
  },
  {
    name: 'buyer-16-youre-back',
    group: 'Buyer',
    sentFrom: 'Admin restores a suspended buyer (people.service)',
    render: () => buyer.backEmail({ firstName: 'Abdulbasit', reason: 'expired' }),
  },
  /* ---------------- Seller ---------------- */
  {
    name: 'seller-01-sold-drop-at-hub',
    group: 'Seller',
    sentFrom: 'payment_received alert to the seller, kind sold (notifySellerSold)',
    render: () =>
      seller.soldEmail({
        ...iphone,
        orderNumber: 'GB-MX60KXGQ-EBF7',
        bidCount: 24,
        price: 865_000,
        fee: platformFeeFor(865_000),
        payout: 865_000 - platformFeeFor(865_000),
        dropOffBy: at('2026-11-27T17:00:00Z'),
        hubHours: 'Mon–Sat, 9:00 am – 6:00 pm',
        now,
      }),
  },
  {
    name: 'seller-02-payout-sent',
    group: 'Seller',
    sentFrom: 'Payout alert, status paid (payouts.service settlePayout)',
    render: () =>
      seller.payoutSentEmail({
        amount: 1_282_800,
        orders: [
          { orderNumber: 'GB-MP1A2B3C-0931', amount: 470_000 },
          { orderNumber: 'GB-MP4D5E6F-0902', amount: 627_200 },
          { orderNumber: 'GB-MP7G8H9J-0888', amount: 187_600 },
        ],
        charges: 2_000,
        bankName: 'GTBank',
        last4: '4821',
        accountName: 'TECHSWAP LAGOS LIMITED',
        reference: 'PO-20261124-7F3A2C',
        paidAt: at('2026-11-24T17:00:00Z'),
      }),
  },
  {
    name: 'seller-03-approved-welcome',
    group: 'Seller',
    sentFrom: 'seller_application alert, approved',
    render: () =>
      seller.sellerApprovedEmail({ business: 'TechSwap Lagos Limited', regNumber: 'RC 1873402', sellerCode: 'CV-1042', payoutTo: null }),
  },
  {
    name: 'seller-04-need-one-more-thing',
    group: 'Seller',
    sentFrom: 'seller_application alert, needs_info',
    render: () =>
      seller.sellerNeedsInfoEmail({
        fixes: [{ label: 'Proof of shop address', note: 'the tenancy receipt is from Nov 2024. Upload one from the last 12 months.' }],
      }),
  },
  {
    name: 'seller-05-couldnt-approve',
    group: 'Seller',
    sentFrom: 'seller_application alert, rejected',
    render: () =>
      seller.sellerRejectedEmail({
        reason: "We weren't able to match the CAC registration BN 3318842 to the owner's ID you sent. The name on the ID must match a director or proprietor on the CAC record.",
        reapplyFrom: at('2026-12-26T13:14:00Z'),
      }),
  },
  {
    name: 'seller-06-listing-live',
    group: 'Seller',
    sentFrom: 'auction_created alert, kind approved (now also emailed)',
    render: () =>
      seller.listingLiveEmail({
        auctionId: 'a1b2c3d4-0000-4000-8000-000000000002',
        title: 'AirPods Pro 2 · USB-C',
        imageUrl: PHOTO,
        startPrice: 150_000,
        endsAt: at('2026-11-29T20:00:00Z'),
        watching: 6,
        now,
      }),
  },
  {
    name: 'seller-07-two-quick-fixes',
    group: 'Seller',
    sentFrom: 'system alert, kind changes (now also emailed)',
    render: () =>
      seller.listingFixesEmail({
        title: 'MacBook Pro 14" M3',
        imageUrl: LAPTOP,
        fixes: ['Use photos you took of this item, not pictures from the internet.', 'Add a screenshot of the battery health or charge cycles.'],
      }),
  },
  {
    name: 'seller-08-buyer-reported-problem',
    group: 'Seller',
    sentFrom: 'dispute_opened alert to the seller (order.service createDispute)',
    render: () =>
      seller.caseOpenedSellerEmail({
        caseLabel: 'D-115',
        orderNumber: 'GB-MW10AB2C-7Q11',
        title: 'MacBook Air M1',
        imageUrl: LAPTOP,
        price: 610_000,
        said: "It doesn't work properly",
        payoutOnHold: 610_000 - platformFeeFor(610_000),
        replyBy: at('2026-11-28T15:10:00Z'),
      }),
  },
  {
    name: 'seller-09-didnt-pass-inspection',
    group: 'Seller',
    sentFrom: 'fulfillment_updated alert, hub_failed (hub.service notifySellerHubFailed)',
    render: () =>
      seller.inspectionFailedEmail({
        orderNumber: 'GB-MW91TQ2A-3KD8',
        title: 'Galaxy S23 · 256 GB',
        imageUrl: PHOTO,
        found: 'Screen or touch fault; Battery lower than listed. 2 cm scratch on the screen; battery reads 79% (listing said 90%).',
      }),
  },
  {
    name: 'seller-10-payout-bounced',
    group: 'Seller',
    sentFrom: 'Payout alert, status failed (payouts.service settlePayout)',
    render: () =>
      seller.payoutBouncedEmail({ amount: 427_700, reference: 'PO-20261125-2B91D0', bankName: 'Access Bank', reason: 'Account name mismatch' }),
  },
  /* ---------------- Admin ---------------- */
  {
    name: 'admin-01-invited',
    group: 'Admin',
    sentFrom: 'Team invite (team.service createInvite / resendInvite)',
    render: () =>
      admin.teamInviteEmail({
        inviter: 'Abdulbasit',
        name: 'Musa Bello',
        role: 'Hub staff',
        can: ['Record checklist results and pass or fail orders'],
        link: links.admin('/invite/preview-token'),
        hours: 72,
        email: 'musa@gadgetsbidding.com',
        expiresAt: at('2026-11-29T13:30:00Z'),
      }),
  },
  {
    name: 'admin-02-payout-run-approval',
    group: 'Admin',
    sentFrom: 'Not wired: the 6 pm run is automatic, with no approval step',
    render: () =>
      admin.payoutRunApprovalEmail({
        createdBy: 'Femi Ade',
        createdByRole: 'Finance',
        payouts: 6,
        flagged: [{ name: 'Gidi Phones', why: 'bank changed 2 days ago' }],
        total: 3_445_250,
        threshold: 3_000_000,
        sendAt: at('2026-11-26T17:00:00Z'),
        now,
      }),
  },
  {
    name: 'admin-03-role-changed',
    group: 'Admin',
    sentFrom: 'Team › change role (team.service changeMemberRole)',
    render: () =>
      admin.roleChangedEmail({
        by: 'Abdulbasit',
        from: 'Support',
        to: 'Verification',
        canNow: ['See documents and approve or reject businesses', 'Check new listings before they go live'],
        canNoLonger: ['See cases and decide to refund or release'],
        at: now,
      }),
  },
  {
    name: 'admin-04-reset-password',
    group: 'Admin',
    sentFrom: 'Password reset for an admin account',
    render: () => buyer.passwordResetEmail({ email: 'ngozi@gadgetsbidding.com', code: '771204', minutes: 10, team: true }),
  },
  {
    name: 'admin-05-new-sign-in',
    group: 'Admin',
    sentFrom: 'Not wired: admin sign-ins are only in the audit log',
    render: () =>
      buyer.newSignInEmail({ device: 'Edge on Windows', where: 'Computer Village, Ikeja · approx.', at: at('2026-11-26T08:02:00Z'), team: true, account: 'femi@gadgetsbidding.com' }),
  },
  {
    name: 'admin-06-two-step-reset',
    group: 'Admin',
    sentFrom: 'Team › reset 2-step (team.service resetTwoStep)',
    render: () => admin.teamTwoStepResetEmail({ by: 'Abdulbasit', at: now }),
  },
  {
    name: 'admin-07-access-suspended',
    group: 'Admin',
    sentFrom: 'Team › suspend (team.service suspendMember)',
    render: () =>
      admin.teamSuspendedEmail({ by: 'Abdulbasit', at: at('2026-11-26T15:20:00Z'), email: 'kelechi@gadgetsbidding.com', reason: 'Left the company on Nov 26.' }),
  },
  /* ---------------- Other emails in the same layout ---------------- */
  { name: 'other-01-sign-in-code', group: 'Other', sentFrom: '2-step sign-in by email', render: () => buyer.codeEmail({ code: '602117', minutes: 10, purpose: 'signin' }) },
  { name: 'other-02-confirm-its-you', group: 'Other', sentFrom: '"Confirm it\'s you" code', render: () => buyer.codeEmail({ code: '118204', minutes: 10, purpose: 'confirm' }) },
  { name: 'other-03-new-email-code', group: 'Other', sentFrom: 'Change email: code to the new address', render: () => buyer.codeEmail({ code: '550913', minutes: 10, purpose: 'new_email' }) },
  { name: 'other-04-seller-sign-up-code', group: 'Other', sentFrom: 'Seller sign-up code', render: () => buyer.codeEmail({ code: '903311', minutes: 10, purpose: 'seller_signup' }) },
  { name: 'other-05-staff-join-code', group: 'Other', sentFrom: 'Store staff join code', render: () => buyer.codeEmail({ code: '274660', minutes: 10, purpose: 'staff_join' }) },
  { name: 'other-06-account-exists', group: 'Other', sentFrom: 'Sign-up with a taken email', render: () => buyer.accountExistsEmail() },
  { name: 'other-07-contact-changed', group: 'Other', sentFrom: 'Email changed: heads-up to the old address', render: () => buyer.contactChangedEmail({ kind: 'email' }) },
  {
    name: 'other-08-account-suspended',
    group: 'Other',
    sentFrom: 'Admin suspends a buyer (people.service)',
    render: () => buyer.suspendedEmail({ firstName: 'Tunde', why: 'Two chargebacks after confirmed deliveries.', until: 'Dec 26, 2026' }),
  },
  {
    name: 'other-09-listings-paused',
    group: 'Other',
    sentFrom: 'Admin pauses a seller (people.service)',
    render: () => seller.listingsPausedEmail({ name: 'TechSwap Lagos', why: 'Three refunded cases in 90 days.', until: 'Dec 3, 2026', closeStore: false, liveAuctions: 2 }),
  },
  { name: 'other-10-listings-back', group: 'Other', sentFrom: 'Admin restores a seller', render: () => seller.listingsBackEmail({ firstName: 'Tunde', reason: 'appeal' }) },
  { name: 'other-11-seller-two-step-reset', group: 'Other', sentFrom: 'Admin resets a seller\'s 2-step', render: () => seller.sellerTwoStepResetEmail({ firstName: 'Tunde', resumesOn: 'Nov 29' }) },
  {
    name: 'other-12-store-staff-invite',
    group: 'Other',
    sentFrom: 'Seller adds store staff',
    render: () =>
      seller.storeStaffInviteEmail({ staffName: 'Ifeoma Okeke', business: 'TechSwap Lagos', ownerName: 'Tunde', email: 'ifeoma@example.com', pickupCode: '418 207', idPhrase: 'your NIN slip' }),
  },
  { name: 'other-13-store-closed', group: 'Other', sentFrom: 'Seller closes their store', render: () => seller.storeClosedEmail() },
  { name: 'other-14-store-reopened', group: 'Other', sentFrom: 'Admin reopens a store', render: () => seller.storeReopenedEmail() },
  {
    name: 'other-15-payout-statement',
    group: 'Other',
    sentFrom: '"Email me this statement" on a payout',
    render: () =>
      seller.payoutStatementEmail({
        reference: 'PO-20261124-7F3A2C',
        status: 'Paid',
        when: 'Sent Nov 24, 2026 · 6:00 pm',
        business: 'TechSwap Lagos Limited',
        to: 'GTBank ····4821',
        accountName: 'TECHSWAP LAGOS LIMITED',
        bankReference: null,
        orders: [{ title: 'PS5 Slim', orderNumber: 'GB-MP1A2B3C-0931', soldFor: 500_000, fee: 30_000, payout: 470_000 }],
        charges: [{ reason: 'Hub storage, 2 days', orderNumber: 'GB-MN0X1Y2Z-0777', amount: 2_000 }],
        totals: { sales: 500_000, fees: 30_000, charges: 2_000, paid: 468_000 },
        paid: true,
      }),
  },
  {
    name: 'other-16-plain-alert',
    group: 'Other',
    sentFrom: 'Any other alert with email on (its own title and message)',
    render: () =>
      genericAlertEmail({
        title: "You didn't win this one",
        message: 'AirPods Max sold to another bidder. Nothing was charged and your bid hold is back in your wallet.',
        label: 'Bid alert',
        button: { label: 'Open the app', href: links.app() },
        footer: { kind: 'alerts' },
      }),
  },
  {
    name: 'other-17-account-deleted',
    group: 'Other',
    sentFrom: 'Admin deletes an account on request (accountDeletion.service)',
    render: () => buyer.accountDeletedEmail({ firstName: 'Tunde' }),
  },
];
