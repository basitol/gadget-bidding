import crypto from 'crypto';
import prisma, { disconnectDatabase } from '../config/prisma';
import config from '../config';
import { query } from '../config/database';
import * as orderService from '../services/order/order.service';
import * as walletService from '../services/wallet/wallet.service';
import * as paystackService from '../services/payment/paystack.service';
import * as biddingService from '../services/bidding/bidding.service';
import * as missedPaymentService from '../services/buyer/missedPayment.service';
import { Client } from 'pg';
import {
  BID_COMMITMENT_AMOUNT,
  BID_DEFAULT_PENALTY_AMOUNT,
  BID_PAYMENT_DEADLINE_HOURS,
} from '@gadget-bidding/shared';

type UserSeed = {
  id: string;
  walletId: string;
};

type OrderFixture = {
  seller: UserSeed;
  buyer: UserSeed;
  secondBuyer?: UserSeed;
  auctionId: string;
  orderId: string;
  orderNumber: string;
  bidId: string;
  secondBidId?: string;
  holdId: string;
  totalAmount: number;
  sellerPayout: number;
};

const databaseUrl = process.env.DATABASE_URL || '';

const assert = (condition: unknown, message: string) => {
  if (!condition) {
    throw new Error(message);
  }
};

const toNumber = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  return Number(value.toString());
};

const unique = (label: string) =>
  `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const phone = (suffix: number) => `+23480${String(suffix).padStart(8, '0')}`;

const shippingAddress = {
  full_name: 'Payment E2E Buyer',
  phone_number: '+2348012345678',
  address_line1: '1 Test Street',
  city: 'Ikeja',
  state: 'Lagos',
  country: 'Nigeria',
};

const requireTestDatabase = () => {
  assert(
    databaseUrl.includes('_payment_e2e'),
    'DATABASE_URL must point to a throwaway payment E2E database containing _payment_e2e'
  );
};

const resetDatabase = async () => {
  await query(`
    TRUNCATE TABLE
      audit_logs,
      user_risk_flags,
      disputes,
      notifications,
      payment_transactions,
      wallet_transactions,
      bid_holds,
      bids,
      orders,
      auctions,
      gadgets,
      gadget_categories,
      support_messages,
      support_threads,
      user_verifications,
      refresh_tokens,
      wallets,
      users
    RESTART IDENTITY CASCADE
  `);
};

const createUser = async (
  role: 'bidder' | 'seller',
  suffix: number,
  balance = 0
): Promise<UserSeed> => {
  const user = await prisma.user.create({
    data: {
      phoneNumber: phone(suffix),
      email: `payment-e2e-${suffix}@example.test`,
      fullName: `Payment E2E ${role} ${suffix}`,
      passwordHash: 'test-password-hash',
      role,
      isVerified: true,
      isActive: true,
      wallet: {
        create: {
          balance,
          currency: 'NGN',
          isLocked: false,
        },
      },
    },
    include: { wallet: true },
  });

  assert(user.wallet?.id, `Wallet was not created for ${role}`);
  return { id: user.id, walletId: user.wallet!.id };
};

const createOrderFixture = async (
  suffix: number,
  options: {
    buyerBalance: number;
    totalAmount: number;
    holdAmount?: number;
    paymentStatus?: 'pending' | 'paid' | 'refunded';
    fulfillmentStatus?:
      | 'pending'
      | 'processing'
      | 'sent_to_backoffice'
      | 'received_by_backoffice'
      | 'shipped'
      | 'delivered'
      | 'cancelled';
    payoutStatus?: 'pending' | 'ready' | 'held' | 'paid';
    secondBidAmount?: number;
    createdAt?: Date;
  }
): Promise<OrderFixture> => {
  const seller = await createUser('seller', suffix * 10 + 1, 0);
  const buyer = await createUser(
    'bidder',
    suffix * 10 + 2,
    options.buyerBalance
  );
  const secondBuyer = options.secondBidAmount
    ? await createUser('bidder', suffix * 10 + 3, options.buyerBalance)
    : undefined;
  const holdAmount = options.holdAmount ?? 1000;
  const totalAmount = options.totalAmount;
  const platformFee = totalAmount * 0.05;
  const sellerPayout = totalAmount - platformFee;

  const category = await prisma.gadgetCategory.create({
    data: {
      name: `Payment E2E Category ${suffix}`,
      slug: unique(`payment-e2e-category-${suffix}`),
      isActive: true,
    },
  });

  const gadget = await prisma.gadget.create({
    data: {
      sellerId: seller.id,
      categoryId: category.id,
      title: `Payment E2E Gadget ${suffix}`,
      description: 'Payment E2E test gadget',
      condition: 'excellent',
      images: ['https://example.test/gadget.jpg'],
      status: 'sold',
    },
  });

  const auction = await prisma.auction.create({
    data: {
      gadgetId: gadget.id,
      sellerId: seller.id,
      startingPrice: totalAmount - 1000,
      currentPrice: totalAmount,
      startTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      endTime: new Date(Date.now() - 60 * 60 * 1000),
      status: 'ended',
      winnerId: buyer.id,
      totalBids: 1,
    },
  });

  const bid = await prisma.bid.create({
    data: {
      auctionId: auction.id,
      bidderId: buyer.id,
      amount: totalAmount,
      isWinning: true,
      status: 'won',
    },
  });

  const secondBid = secondBuyer
    ? await prisma.bid.create({
        data: {
          auctionId: auction.id,
          bidderId: secondBuyer.id,
          amount: options.secondBidAmount!,
          isWinning: false,
          status: 'active',
          bidTime: new Date(Date.now() - 90 * 60 * 1000),
        },
      })
    : undefined;

  const hold = await prisma.bidHold.create({
    data: {
      bidId: bid.id,
      walletId: buyer.walletId,
      amount: holdAmount,
      status: 'held',
    },
  });

  const order = await prisma.order.create({
    data: {
      auctionId: auction.id,
      buyerId: buyer.id,
      sellerId: seller.id,
      orderNumber: `PAY-E2E-${suffix}-${Date.now()}`,
      totalAmount,
      platformFee,
      sellerPayout,
      paymentStatus: options.paymentStatus ?? 'pending',
      fulfillmentStatus: options.fulfillmentStatus ?? 'pending',
      payoutStatus: options.payoutStatus ?? 'pending',
      shippingAddress,
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  });

  return {
    seller,
    buyer,
    secondBuyer,
    auctionId: auction.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    bidId: bid.id,
    secondBidId: secondBid?.id,
    holdId: hold.id,
    totalAmount,
    sellerPayout,
  };
};

const walletBalance = async (userId: string) => {
  const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId } });
  return toNumber(wallet.balance);
};

const walletTransactionCount = async (
  walletId: string,
  transactionType: string,
  reference?: string
) =>
  prisma.walletTransaction.count({
    where: {
      walletId,
      transactionType,
      ...(reference ? { reference } : {}),
    },
  });

const waitFor = async (
  assertion: () => Promise<boolean>,
  message: string,
  timeoutMs = 2000
) => {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (await assertion()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  throw new Error(message);
};

const testPaystackWebhookSignature = () => {
  const payload = JSON.stringify({
    event: 'charge.success',
    data: { reference: 'payment-e2e-signature' },
  });
  const validSignature = crypto
    .createHmac('sha512', config.paystack.secretKey)
    .update(payload)
    .digest('hex');

  assert(
    paystackService.verifyWebhookSignature(payload, validSignature),
    'Valid Paystack webhook signature was rejected'
  );
  assert(
    !paystackService.verifyWebhookSignature(payload, 'invalid-signature'),
    'Invalid Paystack webhook signature was accepted'
  );
};

const testWalletFunding = async () => {
  const user = await createUser('bidder', 101, 0);
  const reference = unique('wallet-funding');
  const amount = 25000;

  await prisma.paymentTransaction.create({
    data: {
      userId: user.id,
      paymentGateway: 'paystack',
      gatewayReference: reference,
      amount,
      currency: 'NGN',
      status: 'pending',
      metadata: { purpose: 'wallet_funding' },
    },
  });

  const first = await walletService.processWalletFunding({
    userId: user.id,
    reference,
    amount,
    gatewayResponse: { reference, channel: 'card', status: 'success' },
    source: 'webhook',
    gateway: 'paystack',
  });
  const second = await walletService.processWalletFunding({
    userId: user.id,
    reference,
    amount,
    gatewayResponse: { reference, channel: 'card', status: 'success' },
    source: 'verify',
    gateway: 'paystack',
  });

  assert(
    !first.alreadyProcessed,
    'First wallet funding was treated as duplicate'
  );
  assert(second.alreadyProcessed, 'Duplicate wallet funding was not detected');
  assert(
    (await walletBalance(user.id)) === amount,
    'Wallet funding balance is wrong'
  );
  assert(
    (await walletTransactionCount(user.walletId, 'deposit', reference)) === 1,
    'Duplicate wallet funding created more than one deposit transaction'
  );
};

const testPaystackOrderPayment = async () => {
  const fixture = await createOrderFixture(201, {
    buyerBalance: 1000,
    totalAmount: 150000,
  });
  const reference = unique('order-paystack');

  await prisma.paymentTransaction.create({
    data: {
      userId: fixture.buyer.id,
      paymentGateway: 'paystack',
      gatewayReference: reference,
      amount: fixture.totalAmount,
      currency: 'NGN',
      status: 'pending',
      metadata: {
        purpose: 'order_payment',
        order_id: fixture.orderId,
        order_number: fixture.orderNumber,
      },
    },
  });

  await orderService.processOrderPayment(
    fixture.orderId,
    reference,
    fixture.totalAmount,
    {
      reference,
      status: 'success',
    }
  );
  await orderService.processOrderPayment(
    fixture.orderId,
    reference,
    fixture.totalAmount,
    {
      reference,
      status: 'success',
    }
  );

  const order = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });
  const hold = await prisma.bidHold.findUniqueOrThrow({
    where: { id: fixture.holdId },
  });
  const paymentTx = await prisma.paymentTransaction.findFirstOrThrow({
    where: { gatewayReference: reference },
  });

  assert(
    order.paymentStatus === 'paid',
    'Paystack order payment did not mark order paid'
  );
  assert(
    order.fulfillmentStatus === 'processing',
    'Paystack order payment did not move order to processing'
  );
  assert(
    hold.status === 'released',
    'Paystack order payment did not release bid hold'
  );
  assert(
    paymentTx.status === 'success',
    'Paystack order payment did not mark payment transaction successful'
  );
  assert(
    (await walletBalance(fixture.buyer.id)) === 1000,
    'Paystack order payment incorrectly changed buyer wallet balance'
  );
  assert(
    (await walletTransactionCount(fixture.buyer.walletId, 'bid_release')) === 1,
    'Duplicate Paystack order processing created duplicate bid release transactions'
  );
};

const testWalletOrderPaymentAndRefund = async () => {
  const fixture = await createOrderFixture(301, {
    buyerBalance: 201000,
    totalAmount: 200000,
  });

  await orderService.confirmPayment(fixture.orderId);
  const paidOrder = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });
  const releasedHold = await prisma.bidHold.findUniqueOrThrow({
    where: { id: fixture.holdId },
  });

  assert(
    paidOrder.paymentStatus === 'paid',
    'Wallet payment did not mark order paid'
  );
  assert(
    paidOrder.fulfillmentStatus === 'processing',
    'Wallet payment did not move order to processing'
  );
  assert(
    releasedHold.status === 'released',
    'Wallet payment did not release bid hold'
  );
  assert(
    (await walletBalance(fixture.buyer.id)) === 1000,
    'Wallet payment deducted wrong buyer amount'
  );
  assert(
    (await walletTransactionCount(
      fixture.buyer.walletId,
      'purchase',
      `${fixture.orderNumber}-BUYER-PAYMENT`
    )) === 1,
    'Wallet payment did not create exactly one purchase transaction'
  );

  await orderService.adminUpdateOrder(fixture.orderId, {
    payment_status: 'refunded',
  });
  await orderService.adminUpdateOrder(fixture.orderId, {
    payment_status: 'refunded',
  });

  const refundedOrder = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });

  assert(
    refundedOrder.paymentStatus === 'refunded',
    'Refund did not mark order refunded'
  );
  assert(
    (await walletBalance(fixture.buyer.id)) === 201000,
    'Refund did not restore buyer wallet balance'
  );
  assert(
    (await walletTransactionCount(
      fixture.buyer.walletId,
      'refund',
      fixture.orderNumber
    )) === 1,
    'Duplicate refund protection failed'
  );
};

const testPayoutRelease = async () => {
  const fixture = await createOrderFixture(401, {
    buyerBalance: 1000,
    totalAmount: 180000,
    paymentStatus: 'paid',
    fulfillmentStatus: 'shipped',
  });

  // Courier marks it delivered: the buyer still has CONFIRM_WINDOW_HOURS to report a problem,
  // so the payout must wait.
  await orderService.adminUpdateOrder(fixture.orderId, {
    fulfillment_status: 'delivered',
  });
  const deliveredOrder = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });
  assert(
    deliveredOrder.payoutStatus === 'pending',
    'Payout was released before the buyer confirmed delivery'
  );

  await orderService.confirmDelivery(fixture.orderId, fixture.buyer.id);

  const readyOrder = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });
  assert(
    readyOrder.payoutStatus === 'ready' && Boolean(readyOrder.buyerConfirmedAt),
    'Confirmed delivery did not enter payout queue'
  );

  await orderService.adminUpdateOrder(fixture.orderId, {
    payout_status: 'paid',
    payout_reference: 'PAYMENT-E2E-PAYOUT',
  });
  await orderService.adminUpdateOrder(fixture.orderId, {
    payout_status: 'paid',
    payout_reference: 'PAYMENT-E2E-PAYOUT',
  });

  const paidOutOrder = await prisma.order.findUniqueOrThrow({
    where: { id: fixture.orderId },
  });

  assert(
    paidOutOrder.payoutStatus === 'paid',
    'Payout release did not mark payout paid'
  );
  assert(
    Boolean(paidOutOrder.payoutPaidAt),
    'Payout paid timestamp was not set'
  );
  assert(
    (await walletBalance(fixture.seller.id)) === fixture.sellerPayout,
    'Payout release credited wrong seller wallet amount'
  );
  assert(
    (await walletTransactionCount(
      fixture.seller.walletId,
      'sale',
      fixture.orderNumber
    )) === 1,
    'Duplicate payout protection failed'
  );
};

/**
 * Missed payment (current policy, see docs/ai/DECISIONS.md): the ₦1,000 commitment is kept and
 * the miss recorded, the account is NOT suspended or locked, and the order goes to the next
 * bidder as a second-chance offer with its own clock.
 */
const testMissedPaymentSecondChance = async () => {
  const secondBidAmount = 190000;
  const fixture = await createOrderFixture(501, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 200000,
    secondBidAmount,
    createdAt: new Date(
      Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000
    ),
  });

  assert(fixture.secondBuyer, 'Second bidder fixture was not created');
  assert(fixture.secondBidId, 'Second bid fixture was not created');

  const expiredCount = await orderService.expirePendingOrders();
  assert(expiredCount === 1, 'Expired unpaid order count was wrong');

  const [defaultedBuyer, defaultedWallet, chargedHold, reassignedOrder, missed] =
    await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: fixture.buyer.id } }),
      prisma.wallet.findUniqueOrThrow({
        where: { id: fixture.buyer.walletId },
      }),
      prisma.bidHold.findUniqueOrThrow({ where: { id: fixture.holdId } }),
      prisma.order.findUniqueOrThrow({ where: { id: fixture.orderId } }),
      prisma.missedPayment.count({ where: { userId: fixture.buyer.id } }),
    ]);

  assert(
    defaultedBuyer.isActive === true && defaultedWallet.isLocked === false,
    'A single missed payment must not suspend the account or lock the wallet'
  );
  assert(
    !defaultedBuyer.biddingPausedUntil,
    'Bidding was paused after only one missed payment'
  );
  assert(missed === 1, 'Missed payment was not recorded');
  assert(
    toNumber(defaultedWallet.balance) === 0,
    'Defaulted winning bidder commitment was not deducted'
  );
  assert(
    chargedHold.status === 'charged',
    'Winning bid hold was not charged after missed payment'
  );

  const forfeiture = await prisma.walletTransaction.findFirst({
    where: {
      walletId: fixture.buyer.walletId,
      transactionType: 'fee',
      status: 'completed',
      amount: BID_COMMITMENT_AMOUNT,
    },
  });
  assert(
    Boolean(forfeiture),
    '₦1,000 bid commitment forfeiture was not created'
  );

  const [winningBid, secondBid, auction] = await Promise.all([
    prisma.bid.findUniqueOrThrow({ where: { id: fixture.bidId } }),
    prisma.bid.findUniqueOrThrow({ where: { id: fixture.secondBidId! } }),
    prisma.auction.findUniqueOrThrow({ where: { id: fixture.auctionId } }),
  ]);

  assert(
    winningBid.status === 'withdrawn' && winningBid.isWinning === false,
    'Defaulted winning bid was not withdrawn'
  );
  assert(
    secondBid.status === 'won' && secondBid.isWinning === true,
    'Second-place bid was not promoted to winning'
  );
  assert(
    auction.winnerId === fixture.secondBuyer!.id,
    'Auction winner was not changed to second-place bidder'
  );
  assert(
    reassignedOrder.buyerId === fixture.secondBuyer!.id,
    'Order buyer was not reassigned to second-place bidder'
  );
  assert(
    reassignedOrder.paymentStatus === 'pending' &&
      reassignedOrder.fulfillmentStatus === 'pending',
    'Second-place order was not reset to pending'
  );
  assert(
    Boolean(reassignedOrder.offerExpiresAt) &&
      reassignedOrder.offerExpiresAt!.getTime() > Date.now(),
    'Second-chance offer has no future expiry'
  );
  assert(
    toNumber(reassignedOrder.totalAmount) ===
      secondBidAmount + toNumber(reassignedOrder.deliveryFee),
    'Second-place order amount was not set to second bid amount plus delivery'
  );

  await waitFor(async () => {
    const riskFlagCount = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*)::bigint AS count
      FROM user_risk_flags
      WHERE user_id = ${fixture.buyer.id}::uuid
        AND flag_type = 'missed_bid_payment'
        AND resolved_at IS NULL
    `;
    return Number(riskFlagCount[0]?.count || 0) === 1;
  }, 'Missed bid payment risk flag was not created');
};

/**
 * ₦5,000 fee after a missed payment (owner's rule): bidding is refused until it's paid from the
 * wallet; paying needs enough available money; two taps at once pay once; then bidding works.
 */
const testMissedPaymentFee = async () => {
  const fixture = await createOrderFixture(1001, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 80000,
    createdAt: new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000),
  });
  await orderService.expirePendingOrders();

  const missed = await prisma.missedPayment.findFirstOrThrow({ where: { userId: fixture.buyer.id } });
  assert(toNumber(missed.feeAmount) === BID_DEFAULT_PENALTY_AMOUNT, 'Missed payment has no ₦5,000 fee');
  assert(!missed.feePaidAt, 'Fee should start unpaid');

  const { auctionId } = await createLiveAuction(1002);
  let blockedCode = '';
  try {
    await biddingService.placeBid(fixture.buyer.id, { auction_id: auctionId, amount: 10500 });
  } catch (error) {
    if (error instanceof biddingService.BiddingBlockedError) blockedCode = error.code;
  }
  assert(blockedCode === 'BIDDING_FEE_DUE', `Bid with an unpaid fee was not refused (got "${blockedCode}")`);

  // Commitment already taken, wallet at ₦0: paying must fail and change nothing.
  let shortCode = '';
  try {
    await missedPaymentService.payFees(fixture.buyer.id);
  } catch (error) {
    if (error instanceof missedPaymentService.MissedPaymentFeeError) shortCode = error.code || '';
  }
  assert(shortCode === 'INSUFFICIENT_FUNDS', 'Fee payment without enough money was not refused');

  await prisma.wallet.update({ where: { id: fixture.buyer.walletId }, data: { balance: 8000 } });
  const [first, second] = await Promise.all([
    missedPaymentService.payFees(fixture.buyer.id),
    missedPaymentService.payFees(fixture.buyer.id),
  ]);
  assert(
    first.paid + second.paid === BID_DEFAULT_PENALTY_AMOUNT,
    `Two simultaneous fee payments charged ${first.paid + second.paid}, expected ${BID_DEFAULT_PENALTY_AMOUNT}`
  );
  assert(
    (await walletBalance(fixture.buyer.id)) === 8000 - BID_DEFAULT_PENALTY_AMOUNT,
    'Wallet was not debited exactly once for the fee'
  );
  const feeRows = await prisma.walletTransaction.count({
    where: { walletId: fixture.buyer.walletId, transactionType: 'fee', amount: BID_DEFAULT_PENALTY_AMOUNT },
  });
  assert(feeRows === 1, 'Fee ledger row missing or duplicated');
  const paidRow = await prisma.missedPayment.findUniqueOrThrow({ where: { id: missed.id } });
  assert(Boolean(paidRow.feePaidAt && paidRow.feeReference), 'Missed payment not marked as fee paid');

  await biddingService.placeBid(fixture.buyer.id, { auction_id: auctionId, amount: 10500 });
};

/** Paystack refunds are stubbed here (never call the real API from tests); this records them. */
const stubbedRefunds: string[] = [];
(paystackService as any).refundTransaction = async (reference: string) => {
  stubbedRefunds.push(reference);
  return { id: `e2e-${stubbedRefunds.length}`, status: 'pending' };
};

const orderPaymentRow = (userId: string, orderId: string, orderNumber: string, amount: number, reference: string) =>
  prisma.paymentTransaction.create({
    data: {
      userId,
      paymentGateway: 'paystack',
      gatewayReference: reference,
      amount,
      currency: 'NGN',
      status: 'pending',
      metadata: { purpose: 'order_payment', order_id: orderId, order_number: orderNumber },
    },
  });

/**
 * Two charges for one order (double tap on a saved card, or card + bank transfer both
 * completed, even at the same moment): the order is paid once and the extra charge is refunded.
 */
const testDoublePaymentIsRefunded = async () => {
  const fixture = await createOrderFixture(1101, { buyerBalance: 1000, totalAmount: 120000 });
  const a = unique('double-a');
  const b = unique('double-b');
  await orderPaymentRow(fixture.buyer.id, fixture.orderId, fixture.orderNumber, fixture.totalAmount, a);
  await orderPaymentRow(fixture.buyer.id, fixture.orderId, fixture.orderNumber, fixture.totalAmount, b);
  const before = stubbedRefunds.length;

  await Promise.all([
    orderService.processOrderPayment(fixture.orderId, a, fixture.totalAmount, { reference: a, status: 'success' }),
    orderService.processOrderPayment(fixture.orderId, b, fixture.totalAmount, { reference: b, status: 'success' }),
  ]);
  // Webhook retry of both: nothing more happens.
  await orderService.processOrderPayment(fixture.orderId, a, fixture.totalAmount, { reference: a, status: 'success' });
  await orderService.processOrderPayment(fixture.orderId, b, fixture.totalAmount, { reference: b, status: 'success' });

  const order = await prisma.order.findUniqueOrThrow({ where: { id: fixture.orderId } });
  assert(order.paymentStatus === 'paid', 'Order not paid after two charges');
  const refunded = stubbedRefunds.slice(before);
  assert(refunded.length === 1, `Expected exactly one refund for the extra charge, got ${refunded.length}`);
  const orphan = await prisma.paymentTransaction.findFirstOrThrow({ where: { gatewayReference: refunded[0] } });
  const meta = orphan.metadata as Record<string, unknown>;
  assert(meta.orphaned === 'order_already_paid', `Extra charge not marked orphaned (${String(meta.orphaned)})`);
  assert(Boolean(meta.orphan_refund), 'Orphan refund result not recorded');
};

/** A charge that lands after the order moved to the next bidder is refunded, not applied. */
const testLatePaymentAfterReassignIsRefunded = async () => {
  const fixture = await createOrderFixture(1201, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 90000,
    secondBidAmount: 85000,
    createdAt: new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000),
  });
  const late = unique('late');
  await orderPaymentRow(fixture.buyer.id, fixture.orderId, fixture.orderNumber, fixture.totalAmount, late);
  await orderService.expirePendingOrders();
  const before = stubbedRefunds.length;

  await orderService.processOrderPayment(fixture.orderId, late, fixture.totalAmount, { reference: late, status: 'success' });

  const order = await prisma.order.findUniqueOrThrow({ where: { id: fixture.orderId } });
  assert(order.buyerId === fixture.secondBuyer!.id, 'Order should belong to the second bidder');
  assert(order.paymentStatus === 'pending', "Late payment from the old buyer settled the new buyer's order");
  assert(
    stubbedRefunds.length === before + 1 && stubbedRefunds[before] === late,
    'Late payment from the old buyer was not refunded'
  );
};

/** ₦1,000 in the wallet, bids fired at several auctions at once: only one hold is possible. */
const testParallelBidsCannotOverHold = async () => {
  const bidder = await createUser('bidder', 13001, BID_COMMITMENT_AMOUNT);
  const auctions = await Promise.all([1301, 1302, 1303, 1304].map(n => createLiveAuction(n)));
  const results = await Promise.allSettled(
    auctions.map(a => biddingService.placeBid(bidder.id, { auction_id: a.auctionId, amount: 10500 }))
  );
  const ok = results.filter(r => r.status === 'fulfilled').length;
  const holds = await prisma.bidHold.count({ where: { walletId: bidder.walletId, status: 'held' } });
  assert(ok === 1 && holds === 1, `₦1,000 wallet got ${ok} bids and ${holds} holds; expected 1 and 1`);
};

/** Two expiry runs at once (overlapping ticks, two instances): one miss, one forfeit, one offer. */
const testOverlappingExpiryRunsOnce = async () => {
  const fixture = await createOrderFixture(1401, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 70000,
    secondBidAmount: 65000,
    createdAt: new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000),
  });
  await Promise.all([orderService.expirePendingOrders(), orderService.expirePendingOrders()]);

  const [missed, kept, order] = await Promise.all([
    prisma.missedPayment.count({ where: { userId: fixture.buyer.id } }),
    prisma.walletTransaction.count({ where: { walletId: fixture.buyer.walletId, transactionType: 'fee' } }),
    prisma.order.findUniqueOrThrow({ where: { id: fixture.orderId } }),
  ]);
  assert(missed === 1, `Overlapping expiry recorded ${missed} missed payments`);
  assert(kept === 1, `Overlapping expiry kept the commitment ${kept} times`);
  assert(order.buyerId === fixture.secondBuyer!.id, 'Offer did not go to the second bidder');
};

/** A live auction with a buy-now price, ready for bids. */
const createLiveAuction = async (
  suffix: number,
  options: { endsInMs?: number; buyNowPrice?: number } = {}
) => {
  const seller = await createUser('seller', suffix * 10 + 1, 0);
  const category = await prisma.gadgetCategory.create({
    data: {
      name: `Bidding E2E Category ${suffix}`,
      slug: unique(`bidding-e2e-category-${suffix}`),
      isActive: true,
    },
  });
  const gadget = await prisma.gadget.create({
    data: {
      sellerId: seller.id,
      categoryId: category.id,
      title: `Bidding E2E Gadget ${suffix}`,
      description: 'Bidding E2E test gadget',
      condition: 'excellent',
      images: ['https://example.test/gadget.jpg'],
      status: 'listed',
    },
  });
  const auction = await prisma.auction.create({
    data: {
      gadgetId: gadget.id,
      sellerId: seller.id,
      startingPrice: 10000,
      currentPrice: 10000,
      bidIncrement: 500,
      buyNowPrice: options.buyNowPrice ?? null,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + (options.endsInMs ?? 60 * 60 * 1000)),
      status: 'active',
      totalBids: 0,
    },
  });
  return { seller, gadgetId: gadget.id, auctionId: auction.id };
};

/** Two simultaneous bids at the same amount: the auction row lock lets exactly one win. */
const testConcurrentBidsAreSerialised = async () => {
  const { auctionId } = await createLiveAuction(601);
  const first = await createUser('bidder', 6012, 5000);
  const second = await createUser('bidder', 6013, 5000);

  const results = await Promise.allSettled([
    biddingService.placeBid(first.id, { auction_id: auctionId, amount: 10500 }),
    biddingService.placeBid(second.id, { auction_id: auctionId, amount: 10500 }),
  ]);
  const ok = results.filter(r => r.status === 'fulfilled').length;
  const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];

  assert(ok === 1, `Expected exactly one of two equal simultaneous bids to succeed, got ${ok}`);
  assert(
    /Minimum bid/.test(String(failed[0]?.reason?.message)),
    `Losing simultaneous bid failed for the wrong reason: ${failed[0]?.reason?.message}`
  );

  const [auction, winning, bids] = await Promise.all([
    prisma.auction.findUniqueOrThrow({ where: { id: auctionId } }),
    prisma.bid.count({ where: { auctionId, isWinning: true } }),
    prisma.bid.count({ where: { auctionId } }),
  ]);
  assert(toNumber(auction.currentPrice) === 10500, 'Current price is wrong after simultaneous bids');
  assert(auction.totalBids === 1 && bids === 1, 'Simultaneous bids created more than one bid');
  assert(winning === 1, 'More than one bid is marked winning');
};

/** Buy-now creates its order in the same transaction; a failure rolls the purchase back. */
const testBuyNowIsAtomic = async () => {
  const failing = await createLiveAuction(701, { buyNowPrice: 50000 });
  const buyer = await createUser('bidder', 7012, 0);

  let threw = false;
  try {
    await biddingService.buyNow(buyer.id, failing.auctionId, async () => {
      throw new Error('order creation failed (simulated)');
    });
  } catch {
    threw = true;
  }
  assert(threw, 'Buy-now did not surface the order failure');
  const untouched = await prisma.auction.findUniqueOrThrow({ where: { id: failing.auctionId } });
  assert(
    untouched.status === 'active' && !untouched.winnerId,
    'Failed buy-now left the auction ended without an order'
  );
  assert(
    (await prisma.bid.count({ where: { auctionId: failing.auctionId } })) === 0,
    'Failed buy-now left a bid behind'
  );

  const ok = await createLiveAuction(702, { buyNowPrice: 60000 });
  const { bid, after: order } = await biddingService.buyNow(buyer.id, ok.auctionId, (tx, won) =>
    orderService.createOrderFromAuctionInTx(tx, ok.auctionId, buyer.id, won.amount)
  );
  assert(bid.amount === 60000, 'Buy-now bid amount is wrong');
  assert(order?.order_number, 'Buy-now did not return the order');
  const [ended, saved] = await Promise.all([
    prisma.auction.findUniqueOrThrow({ where: { id: ok.auctionId } }),
    prisma.order.findUnique({ where: { auctionId: ok.auctionId } }),
  ]);
  assert(ended.status === 'ended' && ended.winnerId === buyer.id, 'Buy-now did not end the auction');
  assert(saved?.buyerId === buyer.id, 'Buy-now order was not saved');
};

/**
 * Ending an auction releases the losers' ₦1,000 holds in the same transaction (with a ledger
 * row), keeps the winner's, and leaves an auction alone if a late bid pushed its end time out.
 */
const testEndAuctionReleasesHolds = async () => {
  const { auctionId } = await createLiveAuction(801);
  const loser = await createUser('bidder', 8012, 5000);
  const winner = await createUser('bidder', 8013, 5000);
  await biddingService.placeBid(loser.id, { auction_id: auctionId, amount: 10500 });
  await biddingService.placeBid(winner.id, { auction_id: auctionId, amount: 11000 });

  // Still running: the job must not end it.
  let notDue = false;
  try {
    await biddingService.endAuction(auctionId);
  } catch (error) {
    notDue = error instanceof biddingService.AuctionNotDueError;
  }
  assert(notDue, 'endAuction ended an auction whose end time is in the future');

  await prisma.auction.update({
    where: { id: auctionId },
    data: { endTime: new Date(Date.now() - 1000) },
  });
  const result = await biddingService.endAuction(auctionId);
  assert(result.winnerId === winner.id, 'Wrong auction winner');

  const holds = await prisma.bidHold.findMany({
    where: { bid: { auctionId } },
    include: { bid: { select: { bidderId: true } } },
  });
  const loserHold = holds.find(h => h.bid?.bidderId === loser.id);
  const winnerHold = holds.find(h => h.bid?.bidderId === winner.id);
  assert(loserHold?.status === 'released', "Loser's hold was not released at auction end");
  assert(winnerHold?.status === 'held', "Winner's hold must stay until payment");
  assert(
    (await walletTransactionCount(loser.walletId, 'bid_release')) === 1,
    "Loser's hold release has no ledger row"
  );
};

/** orders_notify_update: committed status changes notify 'order_updated'; rollbacks don't. */
const testOrderUpdateNotifies = async () => {
  const fixture = await createOrderFixture(901, {
    buyerBalance: 0,
    totalAmount: 50000,
    paymentStatus: 'paid',
    fulfillmentStatus: 'processing',
  });

  const listener = new Client({ connectionString: databaseUrl });
  const seen: string[] = [];
  listener.on('notification', msg => {
    if (msg.channel === 'order_updated' && msg.payload) seen.push(msg.payload);
  });
  await listener.connect();
  try {
    await listener.query('LISTEN order_updated');

    await prisma
      .$transaction(async tx => {
        await tx.order.update({
          where: { id: fixture.orderId },
          data: { fulfillmentStatus: 'sent_to_backoffice' },
        });
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert(seen.length === 0, 'A rolled-back order change sent a notification');

    await prisma.order.update({
      where: { id: fixture.orderId },
      data: { fulfillmentStatus: 'sent_to_backoffice' },
    });
    await waitFor(
      async () => seen.includes(fixture.orderId),
      'Committed order change did not notify order_updated'
    );
  } finally {
    await listener.end();
  }
};

const tests: Array<[string, () => Promise<void> | void]> = [
  ['Paystack webhook signature verification', testPaystackWebhookSignature],
  ['Paystack wallet funding and duplicate protection', testWalletFunding],
  ['Paystack order payment and duplicate protection', testPaystackOrderPayment],
  ['Wallet order payment and refunds', testWalletOrderPaymentAndRefund],
  ['Payout waits for buyer confirmation, then pays once', testPayoutRelease],
  ['Missed payment keeps commitment and offers second chance', testMissedPaymentSecondChance],
  ['Simultaneous equal bids: only one wins', testConcurrentBidsAreSerialised],
  ['Buy-now order is atomic', testBuyNowIsAtomic],
  ['Auction end releases losers’ holds atomically', testEndAuctionReleasesHolds],
  ['Order changes notify admins on commit only', testOrderUpdateNotifies],
  ['₦5,000 fee blocks bidding until paid once from the wallet', testMissedPaymentFee],
  ['Two charges for one order: paid once, extra refunded', testDoublePaymentIsRefunded],
  ['Late payment after reassignment is refunded', testLatePaymentAfterReassignIsRefunded],
  ['Parallel bids cannot hold more than the wallet has', testParallelBidsCannotOverHold],
  ['Overlapping expiry runs act once', testOverlappingExpiryRunsOnce],
];

const run = async () => {
  requireTestDatabase();
  await resetDatabase();

  for (const [name, test] of tests) {
    process.stdout.write(`• ${name} ... `);
    await test();
    process.stdout.write('ok\n');
  }
};

run()
  .then(async () => {
    await disconnectDatabase();
    process.stdout.write('Payment E2E harness passed\n');
    process.exit(0);
  })
  .catch(async error => {
    await disconnectDatabase().catch(() => undefined);
    console.error('Payment E2E harness failed');
    console.error(error);
    process.exit(1);
  });
