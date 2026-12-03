/**
 * Buyer emails (owner's email board). Pure: every value comes in through the input, so the preview
 * script and tests render them without a database. Copy follows the real rules (DECISIONS, FLOW),
 * not the board's sample data.
 */
import {
  BID_COMMITMENT,
  MISSED,
  MISSED_PAYMENT_FEE,
  FooterKind,
  RenderedEmail,
  button,
  buttons,
  codeBox,
  naira,
  note,
  p,
  plural,
  product,
  renderEmail,
  small,
  statusList,
  table,
  timeLeft,
  when,
  whenInline,
  lagosDay,
  lagosDateTime,
  StatusRow,
} from './kit';
import { links } from './links';

export interface Item {
  title: string;
  imageUrl?: string | null;
}

/* ---------------- Codes ---------------- */

export type CodePurpose = 'signup' | 'signin' | 'confirm' | 'new_email' | 'staff_join' | 'seller_signup' | 'code';

const CODE_COPY: Record<CodePurpose, { label: string; heading: string; lead: string; ignore: string; preheader: string }> = {
  signup: {
    label: 'Account',
    heading: 'Confirm your email',
    lead: 'Enter this code in the app to finish signing up.',
    ignore: "Didn't try to sign up? You can ignore this email — no account is created without the code.",
    preheader: 'Enter it in the app to confirm your email.',
  },
  seller_signup: {
    label: 'Seller account',
    heading: 'Confirm your business email',
    lead: 'Enter this code in the app to keep setting up your seller account.',
    ignore: "Didn't try to sell with us? You can ignore this email — nothing is set up without the code.",
    preheader: 'Enter it in the app to confirm your business email.',
  },
  staff_join: {
    label: 'Store team',
    heading: 'Join your store team',
    lead: 'Enter this code in the app to finish joining the store team.',
    ignore: "Weren't expecting this? You can ignore this email — nothing happens without the code.",
    preheader: 'Enter it in the app to join the store team.',
  },
  signin: {
    label: 'Security',
    heading: 'Your sign-in code',
    lead: 'Enter this code in the app to finish signing in.',
    ignore:
      "Didn't try to sign in? Someone may know your password. Don't share this code, and change your password in the app under Profile › Password & security.",
    preheader: 'Enter it to finish signing in.',
  },
  confirm: {
    label: 'Security',
    heading: "Confirm it's you",
    lead: 'Enter this code in the app to confirm the change you asked for.',
    ignore: "Didn't ask for this? Don't share this code. Nothing changes without it.",
    preheader: 'Enter it in the app to confirm the change.',
  },
  new_email: {
    label: 'Account',
    heading: 'Confirm your new email',
    lead: 'Enter this code in the app to start using this email for Gadgets Bidding.',
    ignore: "Didn't ask for this? You can ignore this email — nothing changes without the code.",
    preheader: 'Enter it in the app to confirm your new email.',
  },
  code: {
    label: 'Account',
    heading: 'Your code',
    lead: 'Enter this code in the Gadgets Bidding app.',
    ignore: "Didn't ask for this? You can ignore this email. Don't share the code with anyone.",
    preheader: 'Enter it in the app.',
  },
};

export const codeEmail = (i: { code: string; minutes: number; purpose?: CodePurpose }): RenderedEmail => {
  const c = CODE_COPY[i.purpose ?? 'code'];
  const spaced = i.code.length === 6 ? `${i.code.slice(0, 3)} ${i.code.slice(3)}` : i.code;
  return renderEmail({
    subject: `Your Gadgets Bidding code: ${spaced}`,
    preheader: `${c.preheader} It expires in ${plural(i.minutes, 'minute')}.`,
    label: c.label,
    heading: c.heading,
    body: [p(c.lead, 16), codeBox(i.code), p(`It expires in **${plural(i.minutes, 'minute')}**.`), note(c.ignore, 'grey')],
    footer: { kind: 'account' },
  });
};

/** Password reset: the app takes a 6-digit code (not a link). */
export const passwordResetEmail = (i: { email: string; code: string; minutes: number; team?: boolean }): RenderedEmail =>
  renderEmail({
    subject: i.team ? 'Reset your Gadgets Bidding Admin password' : 'Reset your Gadgets Bidding password',
    preheader: `This code works for ${plural(i.minutes, 'minute')}.`,
    label: 'Security',
    icon: { name: 'shield', tone: 'blue' },
    heading: 'Reset your password',
    body: [
      p(
        i.team
          ? `Someone asked to reset the password for **${i.email}**. If it was you, enter this code on the sign-in page.`
          : `Someone asked to reset the password for **${i.email}**. If that was you, enter this code in the app.`,
        16
      ),
      codeBox(i.code),
      p(
        i.team
          ? `The code works for **${plural(i.minutes, 'minute')}** and only once. You'll still need your 2-step code to sign in.`
          : `The code works for **${plural(i.minutes, 'minute')}**, once.`
      ),
      note(
        i.team
          ? "Didn't ask for this? Ignore this email — your password stays the same. If it keeps happening, tell a Super admin."
          : "Didn't ask for this? Ignore this email — your password won't change.",
        'grey'
      ),
    ],
    footer: i.team ? { kind: 'team' } : { kind: 'account' },
  });

/** Someone tried to sign up with an email that already has an account (we never say so on screen). */
export const accountExistsEmail = (): RenderedEmail =>
  renderEmail({
    subject: 'You already have a Gadgets Bidding account',
    preheader: 'Someone tried to sign up with this email. Log in instead.',
    label: 'Account',
    icon: { name: 'shield', tone: 'blue' },
    heading: 'You already have an account',
    body: [
      p('Someone just tried to create a new Gadgets Bidding account with this email or your phone number. You already have one, so we didn\'t make another.'),
      p('If it was you, log in instead. Forgotten your password? Choose **Forgot password** on the log in screen.'),
      button('Open the app', links.app()),
      note("If it wasn't you, there's nothing to do. Nobody can sign in without your password.", 'grey'),
    ],
    footer: { kind: 'account' },
  });

/* ---------------- Bidding ---------------- */

export interface OutbidInput extends Item {
  auctionId: string;
  /** "Grade A · ends in 24 minutes" is built from these. */
  condition?: string | null;
  endsAt: Date;
  yourBid?: number | null;
  highestBid: number;
  nextBid: number;
  /** Their auto-bid stopped at its maximum. */
  autoBidMax?: number | null;
  unsubscribeUrl: string | null;
  now?: Date;
}

export const outbidEmail = (i: OutbidInput): RenderedEmail => {
  const left = timeLeft(i.endsAt, i.now);
  return renderEmail({
    subject: `You've been outbid on ${i.title}`,
    preheader: `The highest bid is now ${naira(i.highestBid)} — ${left} left.`,
    label: 'Bid alert',
    icon: { name: 'gavel', tone: 'amber' },
    heading: i.autoBidMax ? 'Your auto-bid reached its max' : 'Someone bid more than you',
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: [i.condition, `ends in ${left}`].filter(Boolean).join(' · ') }),
      table([
        i.yourBid ? ['Your bid', naira(i.yourBid), { strike: true }] : null,
        i.autoBidMax ? ['Your auto-bid max', naira(i.autoBidMax)] : null,
        ['Highest bid now', naira(i.highestBid)],
        ['Next bid at least', naira(i.nextBid)],
      ]),
      button(`Bid ${naira(i.nextBid)}`, links.auction(i.auctionId)),
      small(
        i.autoBidMax
          ? 'Raise your maximum and we\'ll keep bidding for you, up to your new limit.'
          : "Tired of checking? Set a maximum with auto-bid and we'll bid for you, up to your limit."
      ),
    ],
    footer: { kind: 'bids', unsubscribeUrl: i.unsubscribeUrl },
  });
};

export interface EndingSoonInput extends Item {
  auctionId: string;
  highestBid: number;
  bidCount: number;
  yourTopBid: number;
  nextBid: number;
  endsAt: Date;
  /** auctions.auto_extend_minutes: a late bid moves the end to this long after it. */
  extendMinutes: number;
  unsubscribeUrl: string | null;
  now?: Date;
}

/** An hour before the end, to bidders who aren't winning (once per auction). */
export const endingNotWinningEmail = (i: EndingSoonInput): RenderedEmail =>
  renderEmail({
    subject: `Ends in 1 hour: ${i.title} — you're outbid`,
    preheader: `The highest bid is ${naira(i.highestBid)}. One bid could still win it.`,
    label: 'Bid alert',
    icon: { name: 'bell', tone: 'amber' },
    heading: "1 hour left — and you're not winning",
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `Highest bid ${naira(i.highestBid)} · ${plural(i.bidCount, 'bid')}` }),
      table([
        ['Your top bid', naira(i.yourTopBid)],
        ['Next bid at least', naira(i.nextBid)],
        ['Ends', when(i.endsAt, i.now)],
      ]),
      button('Bid again', links.auction(i.auctionId)),
      small(
        i.extendMinutes > 0
          ? `We send this once per auction, an hour before the end, only if you're not winning. A bid in the last ${plural(i.extendMinutes, 'minute')} moves the end to ${plural(i.extendMinutes, 'minute')} after it.`
          : "We send this once per auction, an hour before the end, only if you're not winning."
      ),
    ],
    footer: {
      kind: 'bids',
      line: "You're getting this because you bid on this auction. You can change bid alerts in Notification settings.",
      unsubscribeUrl: i.unsubscribeUrl,
    },
  });

export interface DailyBid {
  title: string;
  amount: number;
  endsAt: Date;
  winning: boolean;
}

/** Daily summary of live bids (no sender yet: see the hand-over). */
export const dailyBidsEmail = (i: { bids: DailyBid[]; unsubscribeUrl: string | null; now?: Date }): RenderedEmail => {
  const winning = i.bids.filter(b => b.winning).length;
  const outbid = i.bids.length - winning;
  const soonest = [...i.bids].sort((a, b) => a.endsAt.getTime() - b.endsAt.getTime())[0];
  const rows: StatusRow[] = i.bids.map(b => ({
    title: b.title,
    line: `${b.winning ? naira(b.amount) : `Now ${naira(b.amount)}`} · ends ${whenInline(b.endsAt, i.now)}`,
    status: b.winning ? 'Winning' : 'Outbid',
    tone: b.winning ? 'green' : 'amber',
  }));
  return renderEmail({
    subject: `Your bids today: winning ${winning}, outbid on ${outbid}`,
    preheader: soonest ? `${soonest.title} ends ${whenInline(soonest.endsAt, i.now)}.` : "Here's where you stand.",
    label: 'Daily summary',
    heading: 'Your bids today',
    body: [
      p("Here's where you stand. We group these into one email so we don't fill your inbox.", 16),
      statusList(rows),
      button('Open My bids', links.app('bids')),
      small('Sent at 8:00 am when you have live bids. Turn it off in Notification settings.'),
    ],
    footer: { kind: 'bids', line: "You're getting this because you have live bids. You can change bid alerts in Notification settings.", unsubscribeUrl: i.unsubscribeUrl },
  });
};

/* ---------------- Winning and paying ---------------- */

/** What happens when the 24 hours run out: a second-chance offer, or the item goes back to the seller. */
export type Unpaid = 'next_bidder' | 'seller';

const missedPaymentLine = (unpaid: Unpaid) =>
  `you lose your ${naira(BID_COMMITMENT)} commitment, pay a ${naira(MISSED_PAYMENT_FEE)} fee before you can bid again, and ${
    unpaid === 'next_bidder' ? "it's offered to the next bidder" : 'it goes back to the seller'
  }.`;

export interface WonInput extends Item {
  orderId?: string | null;
  orderNumber: string;
  winningBid: number;
  deliveryFee: number;
  payBy: Date;
  boughtNow?: boolean;
  unpaid: Unpaid;
  now?: Date;
}

export const wonEmail = (i: WonInput): RenderedEmail =>
  renderEmail({
    subject: i.boughtNow
      ? `Pay within 24 hours to get your ${i.title}`
      : `You won. Pay within 24 hours to secure your ${i.title}`,
    preheader: `Your ${i.boughtNow ? 'buy-now price' : 'winning bid'} was ${naira(i.winningBid)}. Pay by ${whenInline(i.payBy, i.now)}.`,
    label: `Order ${i.orderNumber}`,
    icon: { name: 'gavel', tone: 'green' },
    heading: i.boughtNow ? `The ${i.title} is yours` : `You won the ${i.title}`,
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: 'Sold by a verified seller' }),
      table([
        [i.boughtNow ? 'Buy-now price' : 'Winning bid', naira(i.winningBid)],
        ['Delivery', i.deliveryFee ? naira(i.deliveryFee) : 'Chosen at checkout'],
        ['Pay by', when(i.payBy, i.now)],
      ]),
      note(`**Pay within 24 hours.** If you don't, ${missedPaymentLine(i.unpaid)}`, 'amber'),
      button('Pay now', links.pay(i.orderId)),
      small('Your money is held safely until you confirm the item arrived. Every item is checked at our Computer Village hub first.'),
    ],
    footer: { kind: 'alerts', what: 'bid and order' },
  });

export interface PayReminderInput extends Item {
  orderId?: string | null;
  orderNumber: string;
  winningBid: number;
  deliveryFee: number;
  total: number;
  payBy: Date;
  boughtNow?: boolean;
  unpaid: Unpaid;
  now?: Date;
}

export const payReminderEmail = (i: PayReminderInput): RenderedEmail => {
  const left = timeLeft(i.payBy, i.now);
  return renderEmail({
    subject: `Reminder: pay for your ${i.title} within ${left}`,
    preheader: i.unpaid === 'next_bidder' ? 'Otherwise it goes to the next bidder.' : 'Otherwise it goes back to the seller.',
    label: `Order ${i.orderNumber}`,
    icon: { name: 'wallet', tone: 'amber' },
    heading: `${left.charAt(0).toUpperCase()}${left.slice(1)} left to pay`,
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `${i.boughtNow ? 'Bought now' : 'You won'} at ${naira(i.winningBid)}` }),
      table([
        [i.boughtNow ? 'Buy-now price' : 'Winning bid', naira(i.winningBid)],
        ['Delivery', i.deliveryFee ? naira(i.deliveryFee) : 'Chosen at checkout'],
        ['Total', naira(i.total), { strong: true }],
      ]),
      button('Pay now', links.pay(i.orderId)),
      note(
        `Pay from your wallet, by card, bank transfer or USSD. If you don't pay by **${whenInline(i.payBy, i.now)}**, ${missedPaymentLine(i.unpaid)}`,
        'amber'
      ),
    ],
    footer: { kind: 'alerts', what: 'payment reminder' },
  });
};

export interface SecondChanceInput extends Item {
  orderId?: string | null;
  yourBid: number;
  offerEndsAt: Date;
  now?: Date;
}

export const secondChanceEmail = (i: SecondChanceInput): RenderedEmail => {
  const left = timeLeft(i.offerEndsAt, i.now);
  return renderEmail({
    subject: `Good news: the ${i.title} is yours at ${naira(i.yourBid)} if you want it`,
    preheader: `The winner didn't pay. You have ${left} to accept.`,
    label: 'Second chance',
    icon: { name: 'gavel', tone: 'green' },
    heading: "It's yours if you want it",
    body: [
      p("The winner didn't pay, so we're offering it to you at your highest bid.", 16),
      product({ title: i.title, imageUrl: i.imageUrl, line: `Your bid: ${naira(i.yourBid)}` }),
      button('Accept and pay', links.secondChance(i.orderId)),
      p(`Not interested anymore? Do nothing — the offer ends in ${left} and nothing is charged. If you accept, you have 24 hours to pay.`),
      small('Same protection as always: checked at our hub, money held in escrow until you confirm.'),
    ],
    footer: { kind: 'alerts', what: 'bid and order' },
  });
};

export interface ReceiptInput {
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

export const receiptEmail = (r: ReceiptInput, footer: FooterKind = { kind: 'account' }): RenderedEmail =>
  renderEmail({
    subject: `Receipt for order ${r.orderNumber}`,
    preheader: `We received ${naira(r.total)}. Your money is held in escrow.`,
    label: 'Receipt',
    heading: 'Payment received',
    body: [
      p(r.firstName ? `Thanks, ${r.firstName}. Here's your receipt.` : "Thanks. Here's your receipt.", 16),
      table([
        ['Order', r.orderNumber],
        ['Item', r.itemTitle],
        [r.boughtNow ? 'Buy-now price' : 'Winning bid', naira(r.itemAmount)],
        [r.deliveryMethod === 'pickup' ? 'Pickup at the hub' : 'Delivery', r.deliveryFee ? naira(r.deliveryFee) : 'Free'],
        ['Buyer fee', naira(0)],
        ['Total paid', naira(r.total), { strong: true }],
      ]),
      r.paidWith || r.paidAt || r.reference
        ? table([
            r.paidWith ? ['Paid with', r.paidWith] : null,
            r.paidAt ? ['Date', lagosDateTime(r.paidAt)] : null,
            r.reference ? ['Reference', r.reference] : null,
          ])
        : null,
      note('Your money is in escrow. The seller is paid only after you confirm the item arrived okay.', 'green'),
      button('Track my order', links.order(r.orderId)),
    ],
    footer,
  });

/* ---------------- Delivery ---------------- */

export interface OnTheWayInput extends Item {
  orderId?: string | null;
  orderNumber: string;
  checksPassed: number;
  /** "Today · 2:00–4:00 pm". Riders' names stay with our team (staff names never reach buyers). */
  arriving?: string | null;
  address?: string | null;
  pickup?: boolean;
}

export const onTheWayEmail = (i: OnTheWayInput): RenderedEmail =>
  renderEmail({
    subject: `Your ${i.title} is on the way`,
    preheader: i.arriving
      ? `It passed our hub checks and arrives ${i.arriving.replace(/^(Today|Tomorrow)/, w => w.toLowerCase()).replace(' · ', ', ')}.`
      : 'It passed our hub checks and left the hub.',
    label: `Order ${i.orderNumber}`,
    icon: { name: 'truck', tone: 'blue' },
    heading: "It's on the way",
    body: [
      product({ title: i.title, imageUrl: i.imageUrl, line: `Passed all ${i.checksPassed} hub checks` }),
      i.arriving || i.address
        ? table([
            i.arriving ? ['Arriving', i.arriving] : null,
            i.address ? ['To', i.address] : null,
          ])
        : null,
      button('Track delivery', links.order(i.orderId)),
      note("Check it in front of the rider if you can. You'll have 48 hours after delivery to report a problem.", 'grey'),
    ],
    footer: { kind: 'alerts', what: 'delivery update' },
  });

export interface DeliveredInput extends Item {
  orderId?: string | null;
  orderNumber: string;
  deliveredAt: Date;
  now?: Date;
}

export const deliveredConfirmEmail = (i: DeliveredInput): RenderedEmail =>
  renderEmail({
    subject: `Is your ${i.title} as described?`,
    preheader: "Confirm, or tell us within 48 hours if something's wrong.",
    label: `Order ${i.orderNumber}`,
    icon: { name: 'phonecheck', tone: 'green' },
    heading: 'Is everything right?',
    body: [
      p(
        `Your ${i.title} was delivered ${/^(today|yesterday)/.test(whenInline(i.deliveredAt, i.now)) ? '' : 'on '}${whenInline(i.deliveredAt, i.now)}. Please confirm it matches the listing.`
      ),
      buttons({ label: 'Yes, all good', href: links.order(i.orderId) }, { label: 'Report a problem', href: links.report(i.orderId), danger: true }),
      p("If we don't hear from you in **48 hours**, we'll confirm it for you and pay the seller."),
      small('Confirming also lets you rate the seller.'),
    ],
    footer: { kind: 'alerts', what: 'delivery update' },
  });

/* ---------------- Cases and refunds ---------------- */

export interface RefundTo {
  /** "Visa ending 4242", or null for the wallet. */
  card: string | null;
}

const refundWhere = (r: RefundTo) => (r.card ? r.card : 'Your Gadgets Bidding wallet');
const refundWhen = (r: RefundTo) => (r.card ? '3–5 working days' : 'Straight away');

export interface CaseRefundInput extends Item {
  disputeId?: string | null;
  caseLabel: string;
  orderNumber: string;
  reportedAt: Date;
  amount: number;
  refund: RefundTo;
  /** Staff note: what the team found. */
  finding?: string | null;
  /** Days the buyer has to send the item back to the hub (the refund goes out when it arrives). */
  returnDays: number;
}

export const caseRefundEmail = (i: CaseRefundInput): RenderedEmail =>
  renderEmail({
    subject: `Update on case ${i.caseLabel}: you'll get a full refund`,
    preheader: `We decided in your favour. ${naira(i.amount)} comes back to you once the item is back at our hub.`,
    label: `Case ${i.caseLabel}`,
    icon: { name: 'shield', tone: 'green' },
    heading: "Good news — you'll get a full refund",
    body: [
      p("We looked at your report, the hub photos and the seller's reply.", 16),
      product({ title: i.title, imageUrl: i.imageUrl, line: `Order ${i.orderNumber} · reported ${lagosDay(i.reportedAt).replace(/, \d{4}$/, '')}` }),
      table([
        ['Decision', 'Refund in full'],
        ['Amount', naira(i.amount)],
        ['To', refundWhere(i.refund)],
        ['When', `Once the item is back at our hub${i.refund.card ? `, then ${refundWhen(i.refund)}` : ''}`],
      ]),
      i.finding ? note(`**What we found:** ${i.finding}`, 'grey') : null,
      button('View case', links.case(i.disputeId)),
      note(`**Send it back within ${plural(i.returnDays, 'day')}.** Drop it at our hub or book a rider from the case in the app. We refund you as soon as it arrives.`, 'amber'),
    ],
    footer: { kind: 'alerts', what: 'case update' },
  });

export interface RefundSentInput {
  title: string;
  amount: number;
  refund: RefundTo;
  reference?: string | null;
  /** "after reviewing case D-115" / "because it didn't pass our hub check" / "because the order was cancelled". */
  why: string;
}

export const refundSentEmail = (i: RefundSentInput): RenderedEmail =>
  renderEmail({
    subject: `Refund on its way: ${naira(i.amount)}`,
    preheader: i.refund.card ? `Back to ${i.refund.card.replace(/^(Visa|Mastercard|Verve|Card)/, 'your $1')}. Banks usually take 3–5 working days.` : 'Back in your Gadgets Bidding wallet now.',
    label: i.reference ? `Refund ${i.reference}` : 'Refund',
    icon: { name: 'wallet', tone: 'green' },
    heading: i.refund.card ? 'Your refund is on its way' : "You've been refunded",
    body: [
      p(`We've refunded your ${i.title} order ${i.why}.`, 16),
      table([
        ['Refund', naira(i.amount)],
        ['To', refundWhere(i.refund)],
        i.reference ? ['Reference', i.reference] : null,
        ['Expect it', i.refund.card ? 'Within 3–5 working days' : 'Now'],
      ]),
      i.refund.card
        ? note("Card refunds can take a few days to show, depending on your bank. If it hasn't arrived after 10 working days, reply to this email.", 'grey')
        : note('You can bid with it straight away, or send it to your bank from Wallet › Withdraw.', 'grey'),
    ],
    footer: { kind: 'alerts' },
  });

/* ---------------- Security and account ---------------- */

export interface NewSignInInput {
  device: string;
  where: string;
  at: Date;
  team?: boolean;
  /** Admin: the account email shown in the table. */
  account?: string | null;
}

export const newSignInEmail = (i: NewSignInInput): RenderedEmail =>
  renderEmail({
    subject: i.team ? 'New sign-in to your admin account' : 'New sign-in to your Gadgets Bidding account',
    preheader: `${i.device} · ${i.where}. Wasn't you? ${i.team ? 'Act now.' : 'Secure your account.'}`,
    label: 'Security',
    icon: { name: 'shield', tone: i.team ? 'blue' : 'amber' },
    heading: i.team ? 'New sign-in to your account' : 'New sign-in',
    body: [
      p(i.team ? "Your admin account was just used on a device we haven't seen before." : 'Your account was just used on a new device.', 16),
      table([
        ['Device', i.device],
        ['Where', i.where],
        ['When', lagosDateTime(i.at)],
        i.account ? ['Account', i.account] : null,
      ]),
      p(i.team ? "If this was you, you don't need to do anything." : "If this was you, there's nothing to do."),
      button(i.team ? "This wasn't me — secure my account" : "This wasn't me", i.team ? links.admin('/settings/account') : links.app(), true),
      small(
        i.team
          ? 'Change your password in My account and sign out of your other devices there. Then tell a Super admin.'
          : 'Change your password in the app under Profile › Password & security. That signs you out everywhere else.'
      ),
    ],
    footer: i.team ? { kind: 'team' } : { kind: 'account' },
  });

export interface BiddingPausedInput {
  missedOrders: string[];
  pausedUntil: Date;
  feesDue: number;
}

/** 3 missed payments in 90 days: bidding paused for 30 days (no account suspension). */
export const biddingPausedEmail = (i: BiddingPausedInput): RenderedEmail =>
  renderEmail({
    subject: 'Bidding is paused on your Gadgets Bidding account',
    preheader: `You missed ${plural(i.missedOrders.length, 'payment')} in ${MISSED.lookbackDays} days. Bidding is back on ${lagosDay(i.pausedUntil)}.`,
    label: 'Account',
    icon: { name: 'shield', tone: 'red' },
    heading: 'Bidding is paused',
    body: [
      p(
        `We've paused bidding on your account because you won **${plural(i.missedOrders.length, 'auction')} in ${MISSED.lookbackDays} days** and didn't pay for them. It's not fair on sellers or other bidders.`,
        16
      ),
      table([
        ['Missed orders', i.missedOrders.join(', ')],
        ['Bidding paused until', lagosDay(i.pausedUntil)],
        i.feesDue > 0 ? ['Missed-payment fees to pay', naira(i.feesDue)] : null,
      ]),
      note('You can still sign in, pay for orders you\'ve won and use your wallet. Orders you\'ve already paid for will still be delivered.', 'green'),
      p(
        `Each missed payment keeps your ${naira(BID_COMMITMENT)} commitment and adds a ${naira(MISSED_PAYMENT_FEE)} fee, which you pay from your wallet before you bid again.`
      ),
      small('Think this is wrong? Reply to this email and a person will review it.'),
    ],
    footer: { kind: 'alerts' },
  });

export const backEmail = (i: { firstName: string; reason: 'served' | 'mistake' | 'appeal' | 'expired' }): RenderedEmail => {
  const lead =
    i.reason === 'mistake'
      ? 'We suspended your account by mistake. Sorry about that. You can bid, win and pay as normal.'
      : i.reason === 'appeal'
        ? 'We looked at what you sent us and agree. You can bid, win and pay as normal.'
        : 'Your account is active again. You can bid, win and pay as normal.';
  return renderEmail({
    subject: 'Your Gadgets Bidding account is active again',
    preheader: 'You can bid and pay again.',
    label: 'Account',
    icon: { name: 'shield', tone: 'green' },
    heading: "You're back",
    body: [
      p(`Hi ${i.firstName}, ${lead.charAt(0).toLowerCase()}${lead.slice(1)}`),
      button('Explore auctions', links.app('explore')),
      note(
        `Just so you know: a bid is a promise to buy. A missed payment keeps your ${naira(BID_COMMITMENT)} commitment and costs a ${naira(MISSED_PAYMENT_FEE)} fee, and ${MISSED.limit} in ${MISSED.lookbackDays} days pause bidding for ${MISSED.pauseDays} days.`,
        'grey'
      ),
    ],
    footer: { kind: 'account' },
  });
};

/** Our team deleted the account after the person asked (by email). Sent to the old address. */
export const accountDeletedEmail = (i: { firstName: string }): RenderedEmail =>
  renderEmail({
    subject: 'Your Gadgets Bidding account is deleted',
    preheader: "Didn't ask for this? Reply straight away.",
    label: 'Account',
    icon: { name: 'shield', tone: 'grey' },
    heading: 'Your account is deleted',
    body: [
      p(`Hi ${i.firstName}, we've deleted your Gadgets Bidding account, as you asked. Your name, contact details, addresses, saved cards and sign-in details are gone, and you've been signed out everywhere.`, 16),
      p('We keep records of past orders, payments and cases without your name on them, for as long as the law and our payment providers require.'),
      note("**Didn't ask for this?** Reply to this email straight away.", 'red'),
    ],
    footer: { kind: 'account' },
  });

export const suspendedEmail = (i: { firstName: string; why: string; until: string }) =>
  renderEmail({
    subject: 'Your Gadgets Bidding account is suspended',
    preheader: 'Reply to this email to appeal.',
    label: 'Account',
    icon: { name: 'shield', tone: 'red' },
    heading: 'Your account is suspended',
    body: [
      p(`Hi ${i.firstName}, we've suspended your Gadgets Bidding account, so you can't sign in, bid or pay for now.`, 16),
      table([
        ['Why', i.why],
        ['Until', i.until],
        ['Your live bids', 'Withdrawn'],
      ]),
      note('Orders you already paid for will still be delivered. Your money in escrow is safe.', 'green'),
      p('Think this is wrong? Reply to this email and tell us why. Someone from our team reads every reply.'),
    ],
    footer: { kind: 'account' },
  });


/** Heads-up to the OLD address after an email or phone change (a stolen session can't change it quietly). */
export const contactChangedEmail = (i: { kind: 'email' | 'phone' }): RenderedEmail =>
  renderEmail({
    subject: i.kind === 'email' ? 'Your Gadgets Bidding email was changed' : 'Your Gadgets Bidding phone number was changed',
    preheader: "If this was you, there's nothing to do.",
    label: 'Security',
    icon: { name: 'shield', tone: 'amber' },
    heading: i.kind === 'email' ? 'Your email was changed' : 'Your phone number was changed',
    body: [
      p(`The ${i.kind === 'email' ? 'email' : 'phone number'} on your Gadgets Bidding account was just changed. If this was you, there's nothing to do.`),
      note("**Wasn't you?** Reply to this email or contact support in the app straight away.", 'red'),
    ],
    footer: { kind: 'account' },
  });
