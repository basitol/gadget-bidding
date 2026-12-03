/**
 * Seller emails (owner's email board). Pure, like buyer.ts. Fees come from the shared seller policy
 * (8% / 6% / 5%, flat ₦50,000 over ₦1,000,000), never the board's flat 5%.
 */
import {
  PLATFORM_FEE_TIERS,
  RenderedEmail,
  SELLER_POLICY,
  bullets,
  button,
  lagosDateTime,
  lagosDay,
  lagosTime,
  naira,
  note,
  p,
  platformFeeLabel,
  plural,
  product,
  renderEmail,
  small,
  table,
  when,
  whenInline,
} from './kit';
import { links } from './links';


/** "today", "tomorrow" or "on Mon, Dec 7" for a 6:00 pm deadline. */
const onDay = (date: Date, now?: Date) => {
  const w = when(date, now);
  if (w.startsWith('Today')) return 'today';
  if (w.startsWith('Tomorrow')) return 'tomorrow';
  return `on ${w.split(' · ')[0]}`;
};

/** "8% up to ₦100,000, 6% to ₦500,000, 5% to ₦1,000,000 and a flat ₦50,000 above that." */
export const feeRulesLine = (): string => {
  const parts = PLATFORM_FEE_TIERS.map((t, i) => {
    if (t.flat != null) return `a flat ${naira(t.flat)} above that`;
    return i === 0 ? `${t.percent}% up to ${naira(t.upTo)}` : `${t.percent}% to ${naira(t.upTo)}`;
  });
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
};

/* ---------------- Sales ---------------- */

export interface SoldInput {
  orderId?: string | null;
  title: string;
  imageUrl?: string | null;
  orderNumber: string;
  bidCount: number;
  boughtNow?: boolean;
  price: number;
  fee: number;
  payout: number;
  dropOffBy: Date;
  hubHours: string;
  now?: Date;
}

export const soldEmail = (i: SoldInput): RenderedEmail => {
  const by = `${lagosTime(i.dropOffBy)} ${onDay(i.dropOffBy, i.now)}`;
  return renderEmail({
    subject: `Sold: drop your ${i.title} at the hub by ${by}`,
    preheader: `It sold for ${naira(i.price)}. You'll receive ${naira(i.payout)} after the buyer confirms.`,
    label: `Order ${i.orderNumber}`,
    icon: { name: 'tag', tone: 'green' },
    heading: `Sold for ${naira(i.price)}`,
    body: [
      product({
        title: i.title,
        imageUrl: i.imageUrl,
        line: `${i.boughtNow ? 'Bought now' : plural(i.bidCount, 'bid')} · buyer has paid`,
      }),
      table([
        ['Sale price', naira(i.price)],
        [`Platform fee (${platformFeeLabel(i.price)})`, naira(-i.fee)],
        ["You'll receive", naira(i.payout), { strong: true }],
      ]),
      note(
        `**Drop it at our hub by ${by}.** ${SELLER_POLICY.hubAddress} · ${i.hubHours}. Show code ${i.orderNumber}.`,
        'amber'
      ),
      button('Get drop-off code', links.order(i.orderId)),
      small('Sign out of iCloud or Google, reset the device, and pack everything you listed.'),
    ],
    footer: { kind: 'alerts', what: 'sales' },
  });
};

export interface PayoutOrder {
  orderNumber: string;
  amount: number;
}

export interface PayoutSentInput {
  amount: number;
  orders: PayoutOrder[];
  /** Storage, rider or after-payout refund charges taken off this payout. */
  charges: number;
  bankName: string;
  last4: string;
  accountName: string;
  reference: string;
  paidAt: Date;
}

export const payoutSentEmail = (i: PayoutSentInput): RenderedEmail =>
  renderEmail({
    subject: `Payout sent: ${naira(i.amount)}`,
    preheader: `For ${plural(i.orders.length, 'order')}, to your business ${i.bankName} account ending ${i.last4}.`,
    label: 'Payout',
    icon: { name: 'wallet', tone: 'green' },
    heading: `${naira(i.amount)} is on its way`,
    body: [
      p("We've sent your payout. Most banks show it within a few hours.", 16),
      table([
        ...i.orders.map(o => [o.orderNumber, naira(o.amount)] as [string, string]),
        i.charges > 0 ? ['Charges', naira(-i.charges)] : null,
        ['Total', naira(i.amount), { strong: true }],
      ]),
      table([
        ['To', `${i.bankName} ····${i.last4}`],
        ['Account name', i.accountName],
        ['Reference', i.reference],
        ['Date', lagosDateTime(i.paidAt)],
      ]),
      button('See payouts', links.app('payouts')),
      small(
        i.charges > 0
          ? 'Platform fees are already taken off each order. Charges (hub storage, riders or a refund after payout) come off the total.'
          : 'Platform fees are already taken off each order.'
      ),
    ],
    footer: { kind: 'alerts', what: 'payout' },
  });

export interface PayoutBouncedInput {
  amount: number;
  reference: string;
  bankName?: string | null;
  /** What Paystack or the bank said, when we have it. */
  reason?: string | null;
}

export const payoutBouncedEmail = (i: PayoutBouncedInput): RenderedEmail =>
  renderEmail({
    subject: `Your payout of ${naira(i.amount)} didn't go through`,
    preheader: 'Your money is safe with us. We try again in the next 6:00 pm run.',
    label: `Payout ${i.reference}`,
    icon: { name: 'wallet', tone: 'red' },
    heading: 'Your payout bounced',
    body: [
      p(`${i.bankName ? `${i.bankName} didn't accept` : "Your bank didn't accept"} your payout of **${naira(i.amount)}**.`, 16),
      i.reason ? note(`**What the bank said:** ${i.reason}`, 'red') : null,
      table([
        ['Amount', naira(i.amount)],
        ['Reference', i.reference],
        ['Money is', 'Safe with us'],
      ]),
      button('Check payout account', links.app('payout-account')),
      small(
        `We try again in the next 6:00 pm run. If the account details are wrong, change them in the app — a new payout account pauses payouts for ${plural(SELLER_POLICY.payoutHoldDaysAfterAccountChange, 'day')} first, to keep your money safe.`
      ),
    ],
    footer: { kind: 'alerts', what: 'payout' },
  });

/* ---------------- Application (KYB) ---------------- */

export interface ApprovedInput {
  business: string;
  regNumber?: string | null;
  sellerCode: string;
  /** "GTBank ····4821", or null before a payout account is added. */
  payoutTo?: string | null;
}

export const sellerApprovedEmail = (i: ApprovedInput): RenderedEmail =>
  renderEmail({
    subject: "You're approved to sell on Gadgets Bidding",
    preheader: `${i.business} is verified. List your first gadget.`,
    label: 'Seller account',
    icon: { name: 'idcard', tone: 'green' },
    heading: `Welcome, ${i.business}`,
    body: [
      p("We've checked your CAC registration, ID and shop address. You can start listing today.", 16),
      table([
        ['Business', i.regNumber ? `${i.business} · ${i.regNumber}` : i.business],
        ['Seller ID', `${i.sellerCode} (this is what buyers see)`],
        ['Payouts to', i.payoutTo || 'Not set up yet'],
      ]),
      bullets([
        "Set up 2-step sign-in — it's needed before your first payout",
        "Add staff who'll drop off at the hub",
        'List your first gadget — we review listings within 24 hours',
      ]),
      button('List a gadget', links.app('list-gadget')),
    ],
    footer: { kind: 'alerts' },
  });

export interface NeedsInfoInput {
  /** Each flagged item: "Proof of shop address" + the reviewer's note. */
  fixes: { label: string; note?: string | null }[];
  teamNote?: string | null;
}

export const sellerNeedsInfoEmail = (i: NeedsInfoInput): RenderedEmail => {
  const one = i.fixes.length <= 1;
  return renderEmail({
    subject: one ? 'One thing to fix before you can sell' : `${i.fixes.length} things to fix before you can sell`,
    preheader: i.fixes[0]?.note || i.teamNote || 'Open the app to see what to fix.',
    label: 'Seller account',
    icon: { name: 'idcard', tone: 'amber' },
    heading: one ? 'We need one more thing' : 'We need a few more things',
    body: [
      p(`Your application is almost done. Please fix ${one ? 'this' : 'these'}:`, 16),
      i.fixes.length
        ? note(
            i.fixes.map(f => (f.note ? `**${f.label}** — ${f.note}` : `**${f.label}**`)),
            'amber'
          )
        : null,
      i.teamNote ? p(i.teamNote) : null,
      button(i.fixes.some(f => /document|certificate|ID|address/i.test(f.label)) ? 'Upload a new document' : 'Fix it in the app', links.app('application')),
      small('Everything else you sent is approved. We look again within 24 hours of your fix.'),
    ],
    footer: { kind: 'alerts' },
  });
};

export interface RejectedInput {
  reason: string;
  reapplyFrom: Date;
}

export const sellerRejectedEmail = (i: RejectedInput): RenderedEmail =>
  renderEmail({
    subject: "We couldn't approve your seller application",
    preheader: i.reason.length > 90 ? `${i.reason.slice(0, 87).trimEnd()}…` : i.reason,
    label: 'Seller account',
    icon: { name: 'idcard', tone: 'red' },
    heading: "We couldn't approve your application",
    body: [
      p(i.reason, 16),
      note(`You can apply again from **${lagosDay(i.reapplyFrom)}**.`, 'grey'),
      button('See your application', links.app('application')),
      small('Think we got it wrong? Reply to this email and a person will look again.'),
    ],
    footer: { kind: 'alerts' },
  });

/* ---------------- Listings ---------------- */

export interface ListingLiveInput {
  auctionId: string;
  title: string;
  imageUrl?: string | null;
  startPrice: number;
  /** Set when the auction is scheduled to start later (approved, not live yet). */
  startsAt?: Date | null;
  endsAt: Date;
  watching: number;
  now?: Date;
}

export const listingLiveEmail = (i: ListingLiveInput): RenderedEmail => {
  const later = !!i.startsAt && i.startsAt.getTime() > (i.now ?? new Date()).getTime();
  return renderEmail({
    subject: later ? `Your ${i.title} is approved` : `Your ${i.title} is live`,
    preheader: later
      ? `Bidding opens ${whenInline(i.startsAt!, i.now)} at ${naira(i.startPrice)}.`
      : `Bidding starts at ${naira(i.startPrice)} and ends ${whenInline(i.endsAt, i.now)}.`,
    label: 'Listing',
    icon: { name: 'tag', tone: 'green' },
    heading: later ? 'Your listing is approved' : 'Your listing is live',
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `Starts at ${naira(i.startPrice)}` }),
      table([
        later ? ['Bidding opens', when(i.startsAt!, i.now)] : null,
        ['Ends', when(i.endsAt, i.now)],
        i.watching > 0 ? ['Watching already', plural(i.watching, 'person', 'people')] : null,
        ['Fee if it sells', `${platformFeeLabel(i.startPrice)} at ${naira(i.startPrice)}`],
      ]),
      button('View listing', links.auction(i.auctionId)),
      small(`Share the link to get more bidders. You can change the prices until the first bid. Our fee is ${feeRulesLine()}.`),
    ],
    footer: { kind: 'alerts' },
  });
};

export interface ListingFixesInput {
  title: string;
  imageUrl?: string | null;
  fixes: string[];
}

const WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

export const listingFixesEmail = (i: ListingFixesInput): RenderedEmail => {
  const n = Math.max(1, i.fixes.length);
  return renderEmail({
    subject: `Please fix ${n === 1 ? '1 thing' : `${n} things`} on your ${i.title} listing`,
    preheader: "It's hidden until you resubmit.",
    label: 'Listing',
    icon: { name: 'camera', tone: 'amber' },
    heading: n === 1 ? 'One quick fix needed' : `${WORDS[n] ?? n} quick fixes needed`,
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: 'Not live yet' }),
      note(i.fixes.length ? i.fixes : ['Open the listing in the app to see what to change.'], 'amber'),
      button('Fix and resubmit', links.app('listings/changes')),
      small('We look at fixed listings again within 24 hours.'),
    ],
    footer: { kind: 'alerts' },
  });
};

/* ---------------- Cases and the hub ---------------- */

export interface CaseOpenedInput {
  disputeId?: string | null;
  caseLabel: string;
  orderNumber: string;
  title: string;
  imageUrl?: string | null;
  price: number;
  said: string;
  payoutOnHold: number;
  replyBy: Date;
}

export const caseOpenedSellerEmail = (i: CaseOpenedInput): RenderedEmail =>
  renderEmail({
    subject: `A buyer reported a problem with order ${i.orderNumber}`,
    preheader: `Your payout for this order is on hold. Reply within ${SELLER_POLICY.caseReplyHours} hours.`,
    label: `Case ${i.caseLabel}`,
    icon: { name: 'shield', tone: 'violet' },
    heading: 'A buyer reported a problem',
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `Order ${i.orderNumber} · sold for ${naira(i.price)}` }),
      table([
        ['What they said', i.said],
        ['Payout on hold', naira(i.payoutOnHold)],
        ['Reply by', lagosDateTime(i.replyBy)],
      ]),
      button('See the report and reply', links.case(i.disputeId)),
      note('Add photos, screenshots or anything that shows the condition when you listed it. Our team aims to decide within 48 hours.', 'grey'),
    ],
    footer: { kind: 'alerts', what: 'case' },
  });

export interface InspectionFailedInput {
  orderId?: string | null;
  orderNumber: string;
  title: string;
  imageUrl?: string | null;
  /** "Battery lower than listed; screen has a 2 cm scratch…" */
  found: string;
  /** The second check failed too (no more second checks). */
  again?: boolean;
}

export const inspectionFailedEmail = (i: InspectionFailedInput): RenderedEmail =>
  renderEmail({
    subject: i.again ? `Your ${i.title} didn't pass the second check` : `Your ${i.title} didn't pass inspection`,
    preheader: `Choose how to get it back. Free at the hub for ${SELLER_POLICY.freeCollectionDays} days.`,
    label: `Order ${i.orderNumber}`,
    icon: { name: 'box', tone: 'red' },
    heading: i.again ? "The second check didn't pass either" : "It didn't pass inspection",
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `Order ${i.orderNumber}` }),
      note(`**What we found:** ${i.found}`, 'red'),
      table([
        ['Buyer', 'Refunded in full once you choose'],
        ['Your fee', 'None for this order'],
        ['At the hub', `Free for ${plural(SELLER_POLICY.freeCollectionDays, 'day')}`],
        ['After that', `${naira(SELLER_POLICY.storageFeePerDay)} a day`],
      ]),
      button('Choose what happens', links.order(i.orderId)),
      small(
        i.again
          ? `Collect it with your code, or have a rider bring it to your shop for ${naira(SELLER_POLICY.returnDeliveryFee)}.`
          : `Collect it with your code, have a rider bring it to your shop for ${naira(SELLER_POLICY.returnDeliveryFee)}, or — if you think we got it wrong — ask for a second check. A senior inspector looks again, once.`
      ),
    ],
    footer: { kind: 'alerts', what: 'sales' },
  });

/** Our team turned off a seller's 2-step (lost phone and backup codes). */
export const sellerTwoStepResetEmail = (i: { firstName: string; resumesOn: string }): RenderedEmail =>
  renderEmail({
    subject: 'Your 2-step sign-in was turned off',
    preheader: `Payouts are paused until ${i.resumesOn}. Set it up again in the app.`,
    label: 'Security',
    icon: { name: 'shield', tone: 'blue' },
    heading: '2-step sign-in turned off',
    body: [
      p(
        `Hi ${i.firstName}, our team turned off 2-step sign-in on your seller account, as you asked. Your authenticator app and backup codes no longer work, and every device was signed out.`,
        16
      ),
      table([
        ['Payouts paused until', i.resumesOn],
        ['What to do', 'Set up 2-step again in Store › Account'],
      ]),
      note("**Didn't ask for this?** Reply to this email straight away — someone may be trying to get into your account.", 'red'),
    ],
    footer: { kind: 'account' },
  });

export interface StaffInviteInput {
  staffName: string;
  business: string;
  ownerName: string | null;
  email: string;
  pickupCode: string;
  idPhrase: string;
}

export const storeStaffInviteEmail = (i: StaffInviteInput): RenderedEmail => {
  const first = i.staffName.split(' ')[0] || i.staffName;
  const who = i.ownerName ? `${i.ownerName} from ${i.business}` : i.business;
  return renderEmail({
    subject: `${i.business} added you to their team on Gadgets Bidding`,
    preheader: 'Set up your sign-in in the app. Your hub code is inside.',
    label: 'Store team',
    icon: { name: 'store', tone: 'violet' },
    heading: `Hi ${first}, you're on the team`,
    body: [
      p(
        `**${who}** added you as store staff. In the app you can list gadgets, manage listings and orders, send sales to our Computer Village hub, keep the store's details up to date and reply to cases.`,
        16
      ),
      bullets([
        'Get the Gadgets Bidding app.',
        "Tap **I'm a business**, then **I was added to a store team**.",
        `Enter **${i.email}**, the code we email you, and a password.`,
      ]),
      table([
        ['Your hub code', i.pickupCode],
        ['Bring', i.idPhrase.replace(/^your /, 'Your ')],
      ]),
      note("Money stays with the store owner: store staff can't see payouts or the wallet, change the payout account, accept refunds, change the team or close the store.", 'grey'),
      small("Don't know them? Ignore this email — nothing happens unless you join."),
    ],
    footer: { kind: 'account' },
  });
};

export const listingsPausedEmail = (i: { name: string; why: string; until: string; closeStore: boolean; liveAuctions: number }) =>
  renderEmail({
    subject: i.closeStore ? 'Your store is closed' : 'Your listings are paused',
    preheader: 'Reply to this email to appeal.',
    label: 'Seller account',
    icon: { name: 'store', tone: 'red' },
    heading: i.closeStore ? 'Your store is closed' : 'Your listings are paused',
    body: [
      p(
        i.closeStore
          ? `Hi ${i.name}, we've closed your store on Gadgets Bidding. You can't sign in to sell until it's reopened.`
          : `Hi ${i.name}, we've paused your listings on Gadgets Bidding while we look into something.`,
        16
      ),
      table([
        ['Why', i.why],
        ['Until', i.until],
        i.liveAuctions ? ['Live auctions', `${plural(i.liveAuctions, 'auction')} paused, keeping their time`] : null,
        ['Payouts', 'Held until your listings are back'],
      ]),
      note("You can't list anything new for now. Orders you've already sold still go through the hub as usual.", 'grey'),
      p('Think this is wrong? Reply to this email and tell us why. Someone from our team reads every reply.'),
    ],
    footer: { kind: 'account' },
  });

export const listingsBackEmail = (i: { firstName: string; reason: 'served' | 'mistake' | 'appeal' | 'expired' }) => {
  const lead =
    i.reason === 'mistake'
      ? 'We paused your listings by mistake. Sorry about that.'
      : i.reason === 'appeal'
        ? 'We looked at what you sent us and agree.'
        : i.reason === 'expired'
          ? 'Your pause has ended.'
          : 'Thanks for sorting it out.';
  return renderEmail({
    subject: 'Your listings are back',
    preheader: 'You can list and sell again, and payouts start again.',
    label: 'Seller account',
    icon: { name: 'store', tone: 'green' },
    heading: "You're back",
    body: [
      p(`Hi ${i.firstName}, ${lead.charAt(0).toLowerCase()}${lead.slice(1)} You can list and sell again, and payouts start again.`),
      button('Open the app', links.app()),
      note('Any auctions we paused start again with the time they had left.', 'grey'),
    ],
    footer: { kind: 'account' },
  });
};

/* ---------------- Store and statements ---------------- */

export const storeClosedEmail = (): RenderedEmail =>
  renderEmail({
    subject: 'Your store is closed',
    preheader: "Your listings have stopped. Money you're owed is still paid out.",
    label: 'Seller account',
    icon: { name: 'store', tone: 'grey' },
    heading: 'Your store is closed',
    body: [
      p('Your listings have stopped and you can no longer log in to sell.', 16),
      note("Money you're owed is still paid to your payout account in the 6:00 pm payout run.", 'green'),
      small("Want to sell again? Reply to this email or contact us and we'll reopen it."),
    ],
    footer: { kind: 'account' },
  });

export const storeReopenedEmail = (): RenderedEmail =>
  renderEmail({
    subject: 'Your store is open again',
    preheader: 'You can log in to the seller app and list gadgets again.',
    label: 'Seller account',
    icon: { name: 'store', tone: 'green' },
    heading: 'Your store is open again',
    body: [
      p('You can log in to the seller app and list gadgets again.'),
      button('Open the seller app', links.app()),
      note('Listings that were waiting for our check when you closed are under Needs changes. Send them again to list them.', 'grey'),
    ],
    footer: { kind: 'account' },
  });

export interface StatementInput {
  reference: string;
  status: string;
  /** "Sent Nov 24, 2026 · 6:00 pm" */
  when: string;
  business?: string | null;
  to?: string | null;
  accountName?: string | null;
  bankReference?: string | null;
  orders: { title: string; orderNumber: string; soldFor: number; fee: number; payout: number }[];
  charges: { reason: string; orderNumber?: string | null; amount: number }[];
  totals: { sales: number; fees: number; charges: number; paid: number };
  paid: boolean;
}

/** "Email me this statement" on a payout. */
export const payoutStatementEmail = (i: StatementInput): RenderedEmail =>
  renderEmail({
    subject: `Payout ${i.reference} statement: ${naira(i.totals.paid)}`,
    preheader: `${i.when}${i.business ? ` · ${i.business}` : ''}`,
    label: `Payout ${i.reference}`,
    icon: { name: 'wallet', tone: i.paid ? 'green' : 'grey' },
    heading: `Payout ${i.reference}: ${naira(i.totals.paid)}`,
    body: [
      p(`${i.when}${i.business ? ` · ${i.business}` : ''}`, 16),
      table([
        ['Status', i.status],
        i.to ? ['To', i.to] : null,
        i.accountName ? ['Account name', i.accountName] : null,
        ['Reference', i.reference],
        i.bankReference ? ['Bank reference', i.bankReference] : null,
      ]),
      i.orders.length
        ? table(i.orders.map(o => [`${o.title} · ${o.orderNumber}`, `${naira(o.payout)} (sold ${naira(o.soldFor)}, fee ${naira(-o.fee)})`] as [string, string]))
        : null,
      i.charges.length
        ? table(i.charges.map(c => [c.orderNumber ? `${c.reason} · ${c.orderNumber}` : c.reason, naira(-c.amount)] as [string, string]))
        : null,
      table([
        i.orders.length ? ['Sales', naira(i.totals.sales)] : null,
        i.orders.length ? ['Platform fees', naira(-i.totals.fees)] : null,
        i.totals.charges > 0 ? ['Charges', naira(-i.totals.charges)] : null,
        [i.paid ? 'Paid to you' : 'Amount', naira(i.totals.paid), { strong: true }],
      ]),
      small('Not showing in your bank after 24 hours? Give your bank the reference above.'),
    ],
    footer: { kind: 'account' },
  });
