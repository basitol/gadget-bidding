import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import prisma, { disconnectDatabase } from '../config/prisma';
import config from '../config';
import { query } from '../config/database';
import app from '../app';
import { initializeSocket } from '../services/socket/socket.service';
import { generateAccessToken } from '../utils/jwt';
import * as orderService from '../services/order/order.service';
import * as walletService from '../services/wallet/wallet.service';
import * as paystackService from '../services/payment/paystack.service';
import * as biddingService from '../services/bidding/bidding.service';
import * as missedPaymentService from '../services/buyer/missedPayment.service';
import * as idempotencyService from '../services/idempotency/idempotency.service';
import * as payoutsService from '../services/seller/payouts.service';
import * as hubStorage from '../services/seller/hubStorage.service';
import { lastPayoutTime } from '../services/seller/payoutSchedule';
import * as auctionService from '../services/auction/auction.service';
import { recordDevice } from '../services/risk/accountLinks';
import { hashDeviceId } from '../services/auth/trustedDevices';
import { accountDeletionBlocker, eraseAccount } from '../services/auth/auth.service';
import { createRequire } from 'module';
import path from 'path';
import { Client } from 'pg';
import {
  BID_COMMITMENT_AMOUNT,
  BID_DEFAULT_PENALTY_AMOUNT,
  BID_PAYMENT_DEADLINE_HOURS,
} from '@gadget-bidding/shared';

/* ---- Nothing leaves this machine: no Paystack, no SMS, no email, no push ---- */

// scripts/payment-e2e.sh blanks these before .env loads; this is the second lock.
config.email.resendApiKey = '';
config.termii.apiKey = '';
process.env.PUSH_NOTIFICATIONS_DISABLED = 'true';

/** Every Paystack call the code made, answered here instead of by Paystack. */
const paystackCalls: Array<{ method: string; path: string; body: Record<string, any> }> = [];
/** Per-path delay, to hold a request open while a duplicate arrives. */
const paystackDelayMs: Record<string, number> = {};
/** Per-path refusal: Paystack answers 400 with this message (e.g. a transfer it won't start). */
const paystackRefuses: Record<string, string> = {};
/** GET /transfer/verify/:reference: Paystack's status for that transfer. Unlisted = 404 (Paystack never got it). */
const paystackTransferStatus: Record<string, string> = {};
const paystackCallCount = (path: string, match: (body: Record<string, any>) => boolean = () => true) =>
  paystackCalls.filter(c => c.path === path && match(c.body)).length;

const fakePaystack = async (cfg: InternalAxiosRequestConfig) => {
  const url = new URL(String(cfg.url));
  const method = String(cfg.method || 'get').toUpperCase();
  const body = (typeof cfg.data === 'string' ? JSON.parse(cfg.data) : cfg.data) || {};
  paystackCalls.push({ method, path: url.pathname, body });
  const wait = paystackDelayMs[url.pathname] || 0;
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  const answer = (status: number, data: unknown) => ({
    data,
    status,
    statusText: status === 200 ? 'OK' : 'Not Found',
    headers: {},
    config: cfg,
    request: {},
  });
  const ok = (data: unknown) => answer(200, { status: true, message: 'ok', data });
  const n = paystackCalls.length;
  if (paystackRefuses[url.pathname]) {
    const refused = answer(400, { status: false, message: paystackRefuses[url.pathname] });
    throw new AxiosError(`Paystack refused ${url.pathname}`, AxiosError.ERR_BAD_REQUEST, cfg, {}, refused as never);
  }
  if (method === 'GET' && url.pathname.startsWith('/transfer/verify/')) {
    const reference = decodeURIComponent(url.pathname.slice('/transfer/verify/'.length));
    if (paystackTransferStatus[reference]) return ok({ reference, status: paystackTransferStatus[reference] });
  }
  if (method === 'POST' && url.pathname === '/transaction/initialize') {
    return ok({ authorization_url: `https://checkout.paystack.test/${body.reference}`, access_code: `e2e-${n}`, reference: body.reference });
  }
  if (method === 'POST' && url.pathname === '/transferrecipient') return ok({ recipient_code: `RCP_e2e_${n}` });
  if (method === 'POST' && url.pathname === '/transfer') {
    return ok({ transfer_code: `TRF_e2e_${n}`, reference: body.reference, status: 'pending' });
  }
  if (method === 'POST' && url.pathname === '/transaction/charge_authorization') {
    return ok({ status: 'success', reference: body.reference, amount: body.amount, currency: 'NGN', channel: 'card', gateway_response: 'Approved', metadata: body.metadata });
  }
  const missing = answer(404, { status: false, message: 'Not answered by the payment E2E harness' });
  throw new AxiosError(`Paystack ${method} ${url.pathname} is not stubbed`, AxiosError.ERR_BAD_REQUEST, cfg, {}, missing as never);
};

axios.interceptors.request.use(cfg => {
  const url = String(cfg.url || '');
  if (url.startsWith('https://api.paystack.co/')) {
    cfg.adapter = fakePaystack as never;
    return cfg;
  }
  if (/^https?:\/\//i.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url)) {
    throw new Error(`Payment E2E: outbound call to ${new URL(url).host} blocked`);
  }
  return cfg;
});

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
  // Paystack is answered in-process above, but never run with a live key loaded at all.
  assert(
    !config.paystack.secretKey || config.paystack.secretKey.startsWith('sk_test_'),
    'Refusing payment E2E: PAYSTACK_SECRET_KEY must be a test key (sk_test_…)'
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
  role: 'bidder' | 'seller' | 'admin',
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

  // Paid out is final: moving it back to ready would let the 6 pm run pay the seller again.
  for (const back of ['ready', 'pending', 'held']) {
    let refused = false;
    try {
      await orderService.adminUpdateOrder(fixture.orderId, { payout_status: back });
    } catch {
      refused = true;
    }
    assert(refused, `A paid-out order was moved back to ${back}`);
  }
  const stillPaid = await prisma.order.findUniqueOrThrow({ where: { id: fixture.orderId } });
  assert(
    stillPaid.payoutStatus === 'paid' && Boolean(stillPaid.payoutPaidAt),
    'A refused move back changed the paid-out order'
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

/**
 * 3 missed payments in 90 days pause bidding for 30 days (on top of each ₦5,000 fee). A miss
 * older than 90 days doesn't count.
 */
const testThirdMissPausesBidding = async () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const earlierMiss = (userId: string, days: number, n: number) =>
    prisma.missedPayment.create({
      data: {
        userId,
        orderNumber: `MISS-E2E-${n}-${Date.now()}`,
        gadgetTitle: 'Earlier miss',
        winningBid: 50000,
        forfeitedAmount: BID_COMMITMENT_AMOUNT,
        feeAmount: BID_DEFAULT_PENALTY_AMOUNT,
        feePaidAt: daysAgo(days - 1),
        createdAt: daysAgo(days),
      },
    });
  const overdue = new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000);
  const third = await createOrderFixture(1701, { buyerBalance: BID_COMMITMENT_AMOUNT, totalAmount: 60000, createdAt: overdue });
  await earlierMiss(third.buyer.id, 80, 1);
  await earlierMiss(third.buyer.id, 10, 2);
  const oldMiss = await createOrderFixture(1702, { buyerBalance: BID_COMMITMENT_AMOUNT, totalAmount: 60000, createdAt: overdue });
  await earlierMiss(oldMiss.buyer.id, 91, 3);
  await earlierMiss(oldMiss.buyer.id, 10, 4);

  const before = Date.now();
  await orderService.expirePendingOrders();
  const after = Date.now();

  const paused = await prisma.user.findUniqueOrThrow({ where: { id: third.buyer.id } });
  const pausedUntil = paused.biddingPausedUntil?.getTime() ?? 0;
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;
  assert(
    pausedUntil >= before + thirtyDays - 1000 && pausedUntil <= after + thirtyDays + 1000,
    `Third miss in 90 days did not pause bidding for 30 days (until ${paused.biddingPausedUntil?.toISOString()})`
  );
  assert(paused.isActive === true, 'A bidding pause must not suspend the account');
  const notPaused = await prisma.user.findUniqueOrThrow({ where: { id: oldMiss.buyer.id } });
  assert(!notPaused.biddingPausedUntil, 'A miss older than 90 days was counted towards the pause');

  const { auctionId } = await createLiveAuction(1703);
  let code = '';
  try {
    await biddingService.placeBid(third.buyer.id, { auction_id: auctionId, amount: 10500 });
  } catch (error) {
    if (error instanceof biddingService.BiddingBlockedError) code = error.code;
  }
  assert(code === 'BIDDING_PAUSED', `A paused buyer's bid was not refused as paused (got "${code}")`);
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
  // Buy-now takes the ₦1,000 commitment like a bid, so the buyer needs it free.
  const buyer = await createUser('bidder', 7012, BID_COMMITMENT_AMOUNT);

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
  assert(
    (await prisma.bidHold.count({ where: { walletId: buyer.walletId } })) === 0,
    'Failed buy-now left a ₦1,000 hold behind'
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
 * Buy now closes once bids reach its price (buying at it would beat the top bidder for the same
 * or less), and after the end time even before the job has closed the auction.
 */
const testBuyNowClosesAtItsPrice = async () => {
  const { auctionId } = await createLiveAuction(2701, { buyNowPrice: 12000 });
  const bidder = await createUser('bidder', 27012, 5000);
  const buyer = await createUser('bidder', 27013, 5000);

  // A bid at the buy-now price closes it.
  await biddingService.placeBid(bidder.id, { auction_id: auctionId, amount: 12000 });
  let closed = '';
  try {
    await biddingService.buyNow(buyer.id, auctionId, (tx, won) =>
      orderService.createOrderFromAuctionInTx(tx, auctionId, buyer.id, won.amount)
    );
  } catch (error) {
    closed = error instanceof Error ? error.message : String(error);
  }
  assert(/buy now has closed/i.test(closed), `Buy-now at or below the top bid was not refused (${closed || 'it went through'})`);
  const still = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert(still.status === 'active' && !still.winnerId, 'Refused buy-now changed the auction');
  assert(
    (await prisma.bidHold.count({ where: { walletId: buyer.walletId } })) === 0,
    'Refused buy-now left a ₦1,000 hold'
  );

  // Past its end time, not yet closed by the job: refused like a late bid.
  const late = await createLiveAuction(2702, { buyNowPrice: 30000 });
  await prisma.auction.update({ where: { id: late.auctionId }, data: { endTime: new Date(Date.now() - 1000) } });
  let ended = '';
  try {
    await biddingService.buyNow(buyer.id, late.auctionId);
  } catch (error) {
    ended = error instanceof Error ? error.message : String(error);
  }
  assert(/has ended/i.test(ended), `Buy-now after the end time was not refused (${ended || 'it went through'})`);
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

  // The order step fails: the auction isn't ended either (never ended with no order).
  let failed = false;
  try {
    await biddingService.endAuction(auctionId, async () => {
      throw new Error('order step failed');
    });
  } catch {
    failed = true;
  }
  assert(failed, 'endAuction swallowed a failed order step');
  const stillLive = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert(stillLive.status === 'active', 'A failed order step left the auction ended');
  assert((await prisma.order.count({ where: { auctionId } })) === 0, 'A failed order step left an order');
  assert(
    (await prisma.bidHold.count({ where: { bid: { auctionId }, status: 'released' } })) === 0,
    'A failed order step released holds'
  );

  // The next run: ended and its order made together.
  const result = await biddingService.endAuction(auctionId, (tx, winnerId, finalPrice) =>
    orderService.createOrderFromAuctionInTx(tx, auctionId, winnerId, finalPrice)
  );
  assert(result.winnerId === winner.id, 'Wrong auction winner');
  assert(result.won?.buyer_id === winner.id, 'Auction end did not return the winner’s order');
  assert(
    (await prisma.order.findUnique({ where: { auctionId } }))?.buyerId === winner.id,
    'Auction end did not save the order'
  );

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

/* ---------------- Idempotency keys on the money POSTs (ROADMAP #25), through the real API ---------------- */

let apiBase = '';
/** The real Express app (routes, auth, validators, idempotency) on a free local port. */
const startApi = async (): Promise<string> => {
  if (apiBase) return apiBase;
  const server = http.createServer(app);
  initializeSocket(server); // controllers emit bid/auction events
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/${config.apiVersion}`;
  return apiBase;
};

type ApiReply = { status: number; text: string; body: any; replayed: boolean };

const apiPost = async (
  path: string,
  as: { id: string; role?: 'bidder' | 'seller' },
  options: { key?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<ApiReply> => {
  const base = await startApi();
  const token = generateAccessToken({ user_id: as.id, phone_number: '+2348000000000', role: as.role ?? 'bidder' });
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.key ? { 'Idempotency-Key': options.key } : {}),
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(options.body ?? {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body, replayed: res.headers.get('idempotent-replayed') === 'true' };
};

const newKey = () => crypto.randomUUID();

/** Same key twice in a row: the second is the first answer again, byte for byte. */
const assertReplay = (first: ApiReply, second: ApiReply, what: string) => {
  assert(!first.replayed, `${what}: the first request was answered as a replay`);
  assert(second.replayed, `${what}: the retry was not answered from the stored response`);
  assert(
    second.status === first.status && second.text === first.text,
    `${what}: the retry's answer differs from the first (${first.status} vs ${second.status})`
  );
};

/** Same key with a different request: 422 and nothing happens. */
const assertReused = (reply: ApiReply, what: string) => {
  assert(
    reply.status === 422 && reply.body?.code === 'IDEMPOTENCY_KEY_REUSED',
    `${what}: same key with a different request got ${reply.status} ${reply.body?.code ?? reply.text}`
  );
};

/** Two requests with one key at once: one runs; the other is told it's in flight (or, if the
 *  first already answered, gets that answer). Returns the one that ran. */
const assertOneRan = (replies: ApiReply[], okStatus: number, what: string): ApiReply => {
  const ran = replies.filter(r => r.status === okStatus && !r.replayed);
  const other = replies.filter(r => !ran.includes(r));
  assert(ran.length === 1, `${what}: ${ran.length} of ${replies.length} simultaneous duplicates ran (expected 1): ${replies.map(r => r.status).join(', ')}`);
  for (const r of other) {
    const inFlight = r.status === 409 && r.body?.code === 'IDEMPOTENCY_IN_PROGRESS';
    const replay = r.replayed && r.text === ran[0].text;
    assert(inFlight || replay, `${what}: the duplicate got ${r.status} ${r.body?.code ?? ''} instead of 409 or the same answer`);
  }
  return ran[0];
};

const keyRow = (userId: string, key: string) =>
  prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });

/** POST /wallet/fund: a retry gets the same checkout link; Paystack is asked once. */
const testIdempotentWalletFunding = async () => {
  const buyer = await createUser('bidder', 15001, 0);
  const fund = { amount: 5000, email: 'idem-fund@example.com' };
  const paymentRows = () => prisma.paymentTransaction.count({ where: { userId: buyer.id } });
  const inits = () => paystackCallCount('/transaction/initialize', b => b.metadata?.user_id === buyer.id);

  const key = newKey();
  const first = await apiPost('/wallet/fund', buyer, { key, body: fund });
  const second = await apiPost('/wallet/fund', buyer, { key, body: fund });
  assert(first.status === 200 && first.body?.data?.reference, `Wallet funding failed: ${first.status} ${first.text}`);
  assertReplay(first, second, 'Wallet funding');
  assert((await paymentRows()) === 1 && (await inits()) === 1, 'A retried wallet funding started a second checkout');
  const row = await keyRow(buyer.id, key);
  assert(row?.status === 'completed' && row.scope === 'wallet.fund' && row.responseStatus === 200, 'Funding key not stored as completed');

  assertReused(await apiPost('/wallet/fund', buyer, { key, body: { ...fund, amount: 6000 } }), 'Wallet funding');
  assert((await paymentRows()) === 1, 'A reused key with a new amount started a checkout');

  paystackDelayMs['/transaction/initialize'] = 400;
  const both = newKey();
  try {
    assertOneRan(
      await Promise.all([apiPost('/wallet/fund', buyer, { key: both, body: fund }), apiPost('/wallet/fund', buyer, { key: both, body: fund })]),
      200,
      'Wallet funding'
    );
  } finally {
    delete paystackDelayMs['/transaction/initialize'];
  }
  assert((await paymentRows()) === 2 && (await inits()) === 2, 'Simultaneous duplicate fundings started two checkouts');

  // Old app builds send no key: unchanged behaviour, nothing stored.
  const plain = await apiPost('/wallet/fund', buyer, { body: fund });
  assert(plain.status === 200 && !plain.replayed, 'Funding without a key no longer works');
  assert((await prisma.idempotencyKey.count({ where: { userId: buyer.id } })) === 2, 'A request without a key stored one');
};

/** POST /orders/:id/confirm-payment (wallet): the wallet is debited once. */
const testIdempotentWalletOrderPayment = async () => {
  const a = await createOrderFixture(1521, { buyerBalance: 201000, totalAmount: 200000 });
  const path = `/orders/${a.orderId}/confirm-payment`;
  const purchases = (f: OrderFixture) =>
    walletTransactionCount(f.buyer.walletId, 'purchase', `${f.orderNumber}-BUYER-PAYMENT`);

  const key = newKey();
  const first = await apiPost(path, a.buyer, { key });
  const second = await apiPost(path, a.buyer, { key });
  assert(first.status === 200 && first.body?.data?.payment_status === 'paid', `Wallet order payment failed: ${first.status} ${first.text}`);
  assertReplay(first, second, 'Wallet order payment');
  assert((await walletBalance(a.buyer.id)) === 1000 && (await purchases(a)) === 1, 'A retried wallet payment debited twice');
  assertReused(await apiPost(path, a.buyer, { key, body: { note: 'different' } }), 'Wallet order payment');

  const b = await createOrderFixture(1522, { buyerBalance: 201000, totalAmount: 200000 });
  const both = newKey();
  const bPath = `/orders/${b.orderId}/confirm-payment`;
  assertOneRan(await Promise.all([apiPost(bPath, b.buyer, { key: both }), apiPost(bPath, b.buyer, { key: both })]), 200, 'Wallet order payment');
  assert((await walletBalance(b.buyer.id)) === 1000 && (await purchases(b)) === 1, 'Simultaneous duplicate wallet payments debited twice');
};

/** POST /me/orders/:id/pay-with-card: the saved card is charged once (no charge-then-refund). */
const testIdempotentCardPayment = async () => {
  const savedCard = (userId: string, n: number) =>
    prisma.savedCard.create({
      data: {
        userId,
        authorizationCode: `AUTH_e2e_${n}`,
        signature: `SIG_e2e_${n}`,
        email: `idem-card-${n}@example.com`,
        brand: 'visa',
        last4: '4081',
        expMonth: '12',
        expYear: '2030',
      },
    });
  const charges = (orderId: string) =>
    paystackCallCount('/transaction/charge_authorization', b => b.metadata?.order_id === orderId);
  const refundsBefore = stubbedRefunds.length;

  const a = await createOrderFixture(1531, { buyerBalance: 1000, totalAmount: 120000 });
  const cardA = await savedCard(a.buyer.id, 1);
  const key = newKey();
  const path = `/me/orders/${a.orderId}/pay-with-card`;
  const first = await apiPost(path, a.buyer, { key, body: { card_id: cardA.id } });
  const second = await apiPost(path, a.buyer, { key, body: { card_id: cardA.id } });
  assert(first.status === 200, `Saved-card payment failed: ${first.status} ${first.text}`);
  assertReplay(first, second, 'Saved-card payment');
  assert((await charges(a.orderId)) === 1, 'A retried saved-card payment charged the card twice');
  const paidA = await prisma.order.findUniqueOrThrow({ where: { id: a.orderId } });
  assert(paidA.paymentStatus === 'paid', 'Saved-card payment did not mark the order paid');

  const b = await createOrderFixture(1532, { buyerBalance: 1000, totalAmount: 120000 });
  const cardB = await savedCard(b.buyer.id, 2);
  const bPath = `/me/orders/${b.orderId}/pay-with-card`;
  assertReused(await apiPost(bPath, a.buyer, { key, body: { card_id: cardA.id } }), 'Saved-card payment (other order)');

  paystackDelayMs['/transaction/charge_authorization'] = 400;
  const both = newKey();
  try {
    assertOneRan(
      await Promise.all([
        apiPost(bPath, b.buyer, { key: both, body: { card_id: cardB.id } }),
        apiPost(bPath, b.buyer, { key: both, body: { card_id: cardB.id } }),
      ]),
      200,
      'Saved-card payment'
    );
  } finally {
    delete paystackDelayMs['/transaction/charge_authorization'];
  }
  assert((await charges(b.orderId)) === 1, 'Simultaneous duplicate card payments charged the card twice');
  assert(stubbedRefunds.length === refundsBefore, 'A duplicate card payment had to be refunded (it should never have been charged)');
};

/** POST /wallet/withdraw: a retry after a timeout never pays out twice. */
const testIdempotentWithdraw = async () => {
  // Payouts are open with test keys; don't depend on which key .env has.
  const payoutsOpen = walletService.sellerPayoutsOpen;
  (walletService as any).sellerPayoutsOpen = () => true;
  try {
    const seller = await createUser('seller', 15101, 50000);
    await prisma.user.update({
      where: { id: seller.id },
      data: {
        twoFactorEnabled: true,
        payoutBankCode: '001',
        payoutBankName: 'E2E Test Bank',
        payoutAccountNumber: '0000000001',
        payoutAccountName: 'Payment E2E Seller',
      },
    });
    const as = { id: seller.id, role: 'seller' as const };
    const withdrawals = () => walletTransactionCount(seller.walletId, 'withdrawal');
    // Withdrawal transfers only (the 6 pm payout checks send PO-… transfers too).
    const transfers = () => paystackCallCount('/transfer', b => !payoutsService.isPayoutReference(b.reference));

    const key = newKey();
    const first = await apiPost('/wallet/withdraw', as, { key, body: { amount: 10000 } });
    const second = await apiPost('/wallet/withdraw', as, { key, body: { amount: 10000 } });
    assert(first.status === 200 && first.body?.data?.reference, `Withdrawal failed: ${first.status} ${first.text}`);
    assertReplay(first, second, 'Withdrawal');
    assert((await walletBalance(seller.id)) === 40000 && (await withdrawals()) === 1, 'A retried withdrawal paid out twice');
    assert((await transfers()) === 1, 'A retried withdrawal sent two Paystack transfers');

    assertReused(await apiPost('/wallet/withdraw', as, { key, body: { amount: 20000 } }), 'Withdrawal');
    assert((await walletBalance(seller.id)) === 40000, 'A reused key with a new amount paid out');

    paystackDelayMs['/transfer'] = 500;
    const both = newKey();
    let ran: ApiReply;
    try {
      ran = assertOneRan(
        await Promise.all([
          apiPost('/wallet/withdraw', as, { key: both, body: { amount: 5000 } }),
          apiPost('/wallet/withdraw', as, { key: both, body: { amount: 5000 } }),
        ]),
        200,
        'Withdrawal'
      );
    } finally {
      delete paystackDelayMs['/transfer'];
    }
    assert((await walletBalance(seller.id)) === 35000 && (await withdrawals()) === 2, 'Simultaneous duplicate withdrawals paid out twice');
    assert((await transfers()) === 2, 'Simultaneous duplicate withdrawals sent two transfers');
    const later = await apiPost('/wallet/withdraw', as, { key: both, body: { amount: 5000 } });
    assert(later.replayed && later.text === ran.text, 'A retry after the simultaneous pair did not get the stored answer');

    // Buyers (owner's rule): their own-name withdrawal account first; the answer is kept and replayed too.
    const buyer = await createUser('bidder', 15102, 9000);
    const buyerKey = newKey();
    const body = { amount: 5000, bank_code: '001', account_number: '0000000002', account_name: 'Payment E2E Buyer' };
    const off = await apiPost('/wallet/withdraw', buyer, { key: buyerKey, body });
    const offAgain = await apiPost('/wallet/withdraw', buyer, { key: buyerKey, body });
    assert(off.status === 403 && off.body?.code === 'WITHDRAWAL_ACCOUNT_REQUIRED', `Buyer without an account: ${off.status} ${off.text}`);
    assertReplay(off, offAgain, 'Buyer withdraw');
    assert((await walletBalance(buyer.id)) === 9000, 'Buyer withdraw moved money');

    // With an account in their name but 2-step off: refused.
    await prisma.user.update({
      where: { id: buyer.id },
      data: { payoutBankCode: '001', payoutBankName: 'E2E Test Bank', payoutAccountNumber: '0000000002', payoutAccountName: 'Payment E2E Bidder 15102' },
    });
    const noTwoStep = await apiPost('/wallet/withdraw', buyer, { key: newKey(), body: { amount: 5000 } });
    assert(noTwoStep.status === 403 && noTwoStep.body?.code === 'TWO_STEP_REQUIRED', `Buyer without 2-step: ${noTwoStep.status} ${noTwoStep.text}`);
    await prisma.user.update({ where: { id: buyer.id }, data: { twoFactorEnabled: true } });

    const tooSmall = await apiPost('/wallet/withdraw', buyer, { key: newKey(), body: { amount: 500 } });
    assert(tooSmall.status === 400 && tooSmall.body?.code === 'BELOW_MINIMUM', `Below ₦1,000: ${tooSmall.status}`);

    const ok = await apiPost('/wallet/withdraw', buyer, { key: newKey(), body: { amount: 5000 } });
    assert(ok.status === 200 && ok.body?.data?.reference, `Buyer withdrawal failed: ${ok.status} ${ok.text}`);
    assert((await walletBalance(buyer.id)) === 4000, 'Buyer withdrawal took the wrong amount');

    // A recent account change pauses it.
    await prisma.user.update({ where: { id: buyer.id }, data: { payoutsPausedUntil: new Date(Date.now() + 3600_000) } });
    const paused = await apiPost('/wallet/withdraw', buyer, { key: newKey(), body: { amount: 1000 } });
    assert(paused.status === 403 && paused.body?.code === 'WITHDRAWALS_PAUSED', `Paused buyer withdrawal: ${paused.status}`);
  } finally {
    (walletService as any).sellerPayoutsOpen = payoutsOpen;
  }
};

/** POST /bids: a retried bid is placed once (one bid, one ₦1,000 hold). */
const testIdempotentBid = async () => {
  const { auctionId } = await createLiveAuction(1541);
  const first = await createUser('bidder', 15412, 5000);
  const second = await createUser('bidder', 15413, 5000);
  const bids = () => prisma.bid.count({ where: { auctionId } });

  const key = newKey();
  const a = await apiPost('/bids', first, { key, body: { auction_id: auctionId, amount: 10500 } });
  const b = await apiPost('/bids', first, { key, body: { auction_id: auctionId, amount: 10500 } });
  assert(a.status === 201, `Bid failed: ${a.status} ${a.text}`);
  assertReplay(a, b, 'Bid');
  assert((await bids()) === 1, 'A retried bid was placed twice');
  assert((await prisma.bidHold.count({ where: { walletId: first.walletId } })) === 1, 'A retried bid made two holds');

  assertReused(await apiPost('/bids', first, { key, body: { auction_id: auctionId, amount: 11000 } }), 'Bid');
  assert((await bids()) === 1, 'A reused key with a new amount placed a bid');

  const both = newKey();
  assertOneRan(
    await Promise.all([
      apiPost('/bids', second, { key: both, body: { auction_id: auctionId, amount: 11000 } }),
      apiPost('/bids', second, { key: both, body: { auction_id: auctionId, amount: 11000 } }),
    ]),
    201,
    'Bid'
  );
  const auction = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert((await bids()) === 2 && toNumber(auction.currentPrice) === 11000, 'Simultaneous duplicate bids placed two bids');
};

/** Bad keys, a key moved to another endpoint, a stuck claim, expiry and clean-up. */
const testIdempotencyKeyRules = async () => {
  const user = await createUser('bidder', 15501, 0);
  const fund = { amount: 2500, email: 'idem-rules@example.com' };

  const bad = await apiPost('/wallet/fund', user, { key: 'short', body: fund });
  assert(bad.status === 400 && bad.body?.code === 'IDEMPOTENCY_KEY_INVALID', `Malformed key got ${bad.status}`);

  const key = newKey();
  const funded = await apiPost('/wallet/fund', user, { key, body: fund });
  assert(funded.status === 200, `Funding failed: ${funded.status}`);
  const { auctionId } = await createLiveAuction(1551);
  assertReused(await apiPost('/bids', user, { key, body: { auction_id: auctionId, amount: 10500 } }), 'Key moved to another endpoint');
  assert((await prisma.bid.count({ where: { auctionId } })) === 0, 'A key from another endpoint placed a bid');

  // A claim that never answered (process died mid-request): 409, never run again.
  const stuck = newKey();
  await prisma.idempotencyKey.create({
    data: {
      userId: user.id,
      key: stuck,
      scope: 'wallet.fund',
      requestHash: idempotencyService.requestHash('POST', `/api/${config.apiVersion}/wallet/fund`, fund),
      expiresAt: new Date(Date.now() + idempotencyService.IDEMPOTENCY_TTL_MS),
    },
  });
  const rowsBefore = await prisma.paymentTransaction.count({ where: { userId: user.id } });
  const held = await apiPost('/wallet/fund', user, { key: stuck, body: fund });
  assert(held.status === 409 && held.body?.code === 'IDEMPOTENCY_IN_PROGRESS', `Stuck claim got ${held.status}`);
  assert((await prisma.paymentTransaction.count({ where: { userId: user.id } })) === rowsBefore, 'A stuck claim ran again');

  // After 24 h a key is forgotten: the same key starts a new request.
  await prisma.idempotencyKey.update({
    where: { userId_key: { userId: user.id, key } },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const again = await apiPost('/wallet/fund', user, { key, body: fund });
  assert(again.status === 200 && !again.replayed && again.text !== funded.text, 'An expired key was replayed');
  const renewed = await keyRow(user.id, key);
  assert(renewed && renewed.expiresAt.getTime() > Date.now(), 'An expired key was not claimed afresh');

  // The job tick's clean-up removes expired rows and leaves live ones.
  await prisma.idempotencyKey.update({
    where: { userId_key: { userId: user.id, key: stuck } },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const removed = await idempotencyService.deleteExpiredKeys();
  assert(removed >= 1 && !(await keyRow(user.id, stuck)), 'Expired keys were not cleaned up');
  assert(Boolean(await keyRow(user.id, key)), 'Clean-up removed a live key');
};

/* ---------------- The 6 pm seller payout run (runDuePayouts) ---------------- */

const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** A run "two days from now": its 6 pm is after every order these checks make ready. */
const futureRun = () => new Date(Date.now() + 2 * DAY_MS);

/** Payouts live (Paystack transfers) or not (team pays by hand), whatever .env says. */
const withPayoutsLive = async <T>(live: boolean, fn: () => Promise<T>): Promise<T> => {
  const original = walletService.sellerPayoutsLive;
  (walletService as any).sellerPayoutsLive = () => live;
  try {
    return await fn();
  } finally {
    (walletService as any).sellerPayoutsLive = original;
  }
};

/** A seller we can pay: payout account saved and 2-step on (overrides make one we can't). */
const createPayableSeller = async (suffix: number, overrides: Record<string, unknown> = {}) => {
  const seller = await createUser('seller', suffix, 0);
  await prisma.user.update({
    where: { id: seller.id },
    data: {
      twoFactorEnabled: true,
      payoutBankCode: '001',
      payoutBankName: 'E2E Test Bank',
      payoutAccountNumber: String(suffix).padStart(10, '0'),
      payoutAccountName: `Payout E2E Seller ${suffix}`,
      ...overrides,
    },
  });
  return seller;
};

/** A paid, delivered order the buyer confirmed: ready for the next 6 pm payout. */
const createReadyOrder = async (
  seller: UserSeed,
  suffix: number,
  sellerPayout: number,
  payoutStatus: 'ready' | 'pending' = 'ready'
) => {
  const buyer = await createUser('bidder', suffix, 0);
  const category = await prisma.gadgetCategory.create({
    data: { name: `Payout E2E Category ${suffix}`, slug: unique(`payout-e2e-category-${suffix}`), isActive: true },
  });
  const gadget = await prisma.gadget.create({
    data: {
      sellerId: seller.id,
      categoryId: category.id,
      title: `Payout E2E Gadget ${suffix}`,
      description: 'Payout E2E test gadget',
      condition: 'excellent',
      images: ['https://example.test/gadget.jpg'],
      status: 'sold',
    },
  });
  const platformFee = 5000;
  const totalAmount = round2(sellerPayout + platformFee);
  const auction = await prisma.auction.create({
    data: {
      gadgetId: gadget.id,
      sellerId: seller.id,
      startingPrice: 1000,
      currentPrice: totalAmount,
      startTime: new Date(Date.now() - 3 * DAY_MS),
      endTime: new Date(Date.now() - 2 * DAY_MS),
      status: 'ended',
      winnerId: buyer.id,
      totalBids: 1,
    },
  });
  const order = await prisma.order.create({
    data: {
      auctionId: auction.id,
      buyerId: buyer.id,
      sellerId: seller.id,
      orderNumber: `PO-E2E-${suffix}-${Date.now()}`,
      totalAmount,
      platformFee,
      sellerPayout,
      paymentStatus: 'paid',
      fulfillmentStatus: 'delivered',
      payoutStatus,
      buyerConfirmedAt: payoutStatus === 'ready' ? new Date() : null,
      shippingAddress,
    },
  });
  return { id: order.id, buyerId: buyer.id };
};

const createCharge = (sellerId: string, amount: number, reason: string, ageDays: number) =>
  prisma.sellerCharge.create({
    data: { sellerId, amount, reason, createdAt: new Date(Date.now() - ageDays * DAY_MS) },
  });

const batchesOf = (sellerId: string) =>
  prisma.sellerPayout.findMany({ where: { sellerId }, orderBy: { createdAt: 'asc' } });

const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });

/** Transfers asked of Paystack for one payout (Paystack gets the reference in lower case). */
const transfersFor = (reference: string) =>
  paystackCallCount('/transfer', b => b.reference === reference.toLowerCase());

/** The seller's wallet isn't touched: payouts go from our balance to their bank, not via the wallet. */
const assertWalletUntouched = async (seller: UserSeed) => {
  assert((await walletBalance(seller.id)) === 0, 'The payout run changed the seller wallet balance');
  assert(
    (await prisma.walletTransaction.count({ where: { walletId: seller.walletId } })) === 0,
    'The payout run wrote wallet ledger rows for the seller'
  );
};

/** A second copy of payouts.service with its own `running` flag: what a second server would run. */
const secondPayoutsInstance = (): typeof payoutsService => {
  const file = require.resolve('../services/seller/payouts.service');
  const cached = require.cache[file];
  delete require.cache[file];
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(file);
  } finally {
    if (cached) require.cache[file] = cached;
  }
};

/** Paystack transfer webhook through the real route, signed like Paystack signs it. */
const postPaystackWebhook = async (event: string, data: Record<string, unknown>) => {
  const base = await startApi();
  const body = JSON.stringify({ event, data });
  const signature = crypto.createHmac('sha512', config.paystack.secretKey).update(body).digest('hex');
  const res = await fetch(`${base}/webhooks/paystack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature },
    body,
  });
  return res.status;
};

/**
 * Payouts not live (today's setting): one batch per seller for the orders that were ready by the
 * 6 pm run, pending charges taken whole and oldest first while something is left, nothing sent to
 * Paystack, nothing through the wallet. Orders with an open case, not yet confirmed, or ready
 * after the 6 pm, and sellers who can't be paid yet, wait.
 */
const testPayoutRunBatchesDueOrders = () =>
  withPayoutsLive(false, async () => {
    const now = futureRun();
    const slot = lastPayoutTime(now);
    const callsBefore = paystackCalls.length;

    const seller = await createPayableSeller(16001);
    const a = await createReadyOrder(seller, 16011, 57000.1);
    const b = await createReadyOrder(seller, 16012, 95000.25);
    const disputed = await createReadyOrder(seller, 16013, 40000);
    await prisma.dispute.create({
      data: { orderId: disputed.id, raisedBy: disputed.buyerId, disputeType: 'not_working', description: 'Payout E2E open case', status: 'open' },
    });
    const unconfirmed = await createReadyOrder(seller, 16014, 30000, 'pending');
    const oldest = await createCharge(seller.id, 2000, 'Return rider', 3);
    const tooBig = await createCharge(seller.id, 200000, 'Storage', 2);
    const newest = await createCharge(seller.id, 1500, 'Rider pickup', 1);

    // A pause that ended before this 6 pm doesn't hold the payout.
    const resumed = await createPayableSeller(16002, { payoutsPausedUntil: new Date(slot.getTime() - 60_000) });
    const resumedOrder = await createReadyOrder(resumed, 16015, 10000.35);

    // Sellers we can't pay yet: counted, orders left ready.
    const noAccount = await createUser('seller', 16003, 0);
    const noTwoStep = await createPayableSeller(16004, { twoFactorEnabled: false });
    const paused = await createPayableSeller(16005, { payoutsPausedUntil: new Date(slot.getTime() + DAY_MS) });
    const held = await createPayableSeller(16006);
    await prisma.accountRestriction.create({
      data: { userId: held.id, kind: 'pause_listings', reason: 'quality', status: 'active' },
    });
    const inactive = await createPayableSeller(16007, { isActive: false });
    const blocked = [noAccount, noTwoStep, paused, held, inactive];
    const blockedOrders = await Promise.all(blocked.map((s, i) => createReadyOrder(s, 16021 + i, 10000)));
    const only = { sellerIds: [seller.id, resumed.id, ...blocked.map(s => s.id)] };

    // A 6 pm before these orders were ready: nothing is due.
    const early = await payoutsService.runDuePayouts(new Date(Date.now() - 2 * DAY_MS), only);
    assert(
      early && early.created.length === 0 && Object.keys(early.skipped).length === 0,
      `Orders that became ready after the 6 pm were paid in that run: ${JSON.stringify(early)}`
    );

    const run = await payoutsService.runDuePayouts(now, only);
    assert(run, 'The payout run did not run');
    assert(run!.slot === slot.toISOString(), `Run slot ${run!.slot}, expected the last 6 pm Lagos ${slot.toISOString()}`);
    assert(run!.sent === 0, 'Payouts not live, yet the run sent transfers');
    const skipped = Object.entries(run!.skipped).sort().map(([k, v]) => `${k}:${v}`).join(',');
    assert(
      skipped === 'held:1,inactive:1,no_account:1,no_two_step:1,paused:1',
      `Wrong skipped sellers: ${JSON.stringify(run!.skipped)}`
    );
    assert(run!.created.length === 2, `Expected 2 batches (seller, resumed seller), got ${run!.created.length}`);

    const [batch, ...extra] = await batchesOf(seller.id);
    assert(batch && extra.length === 0, 'Expected exactly one batch for the seller');
    // 57,000.10 + 95,000.25 − 2,000 − 1,500 (the ₦200,000 charge is more than is left: it waits).
    const expected = 148500.35;
    assert(toNumber(batch.amount) === expected, `Batch amount ${toNumber(batch.amount)}, expected ${expected}`);
    assert(toNumber(batch.chargesTotal) === 3500, `Charges taken ${toNumber(batch.chargesTotal)}, expected 3500`);
    assert(batch.orderCount === 2, `Batch has ${batch.orderCount} orders, expected 2`);
    assert(batch.status === 'sending' && batch.transferCode === null, 'Hand-paid batch should be sending with no transfer');
    assert(batch.scheduledFor.getTime() === slot.getTime(), 'Batch is not dated to the 6 pm run');
    const lagosDay = new Date(slot.getTime() + 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');
    assert(new RegExp(`^PO-${lagosDay}-[0-9A-F]{6}$`).test(batch.reference), `Bad payout reference ${batch.reference}`);
    assert(
      batch.bankName === 'E2E Test Bank' && batch.accountLast4 === '0000016001'.slice(-4) && batch.accountName === 'Payout E2E Seller 16001',
      'Batch does not record the account it goes to'
    );
    const created = run!.created.find(c => c.seller_id === seller.id);
    assert(created?.id === batch.id && created.amount === expected && created.order_count === 2, 'Run result does not match the batch');

    for (const o of [a, b]) {
      const row = await orderRow(o.id);
      assert(row.payoutStatus === 'sending' && row.payoutBatchId === batch.id, 'A due order was not put in the batch');
    }
    const caseRow = await orderRow(disputed.id);
    assert(caseRow.payoutStatus === 'ready' && !caseRow.payoutBatchId, 'An order with an open case was paid out');
    const unconfirmedRow = await orderRow(unconfirmed.id);
    assert(unconfirmedRow.payoutStatus === 'pending' && !unconfirmedRow.payoutBatchId, 'An unconfirmed order was paid out');

    const charges = await prisma.sellerCharge.findMany({ where: { id: { in: [oldest.id, tooBig.id, newest.id] } } });
    const charge = (id: string) => charges.find(c => c.id === id)!;
    assert(
      charge(oldest.id).status === 'applied' && charge(oldest.id).payoutId === batch.id && charge(newest.id).status === 'applied' && charge(newest.id).payoutId === batch.id,
      'Charges that fit were not taken off the batch'
    );
    assert(charge(tooBig.id).status === 'pending' && !charge(tooBig.id).payoutId, 'A charge bigger than the payout was split or taken');

    const [resumedBatch] = await batchesOf(resumed.id);
    assert(resumedBatch && toNumber(resumedBatch.amount) === 10000.35, 'A seller whose pause ended before 6 pm was not paid');
    assert((await orderRow(resumedOrder.id)).payoutBatchId === resumedBatch.id, 'Resumed seller order not in its batch');

    for (const [i, o] of blockedOrders.entries()) {
      const row = await orderRow(o.id);
      assert(row.payoutStatus === 'ready' && !row.payoutBatchId, `Order of a seller we can't pay (${i}) was batched`);
      assert((await prisma.sellerPayout.count({ where: { sellerId: blocked[i].id } })) === 0, `Seller we can't pay (${i}) got a batch`);
    }

    assert(paystackCalls.length === callsBefore, 'The payout run called Paystack while payouts are not live');
    await assertWalletUntouched(seller);
  });

/**
 * The run happens every 30 s tick, so it must pay once: again in the same window, two calls at
 * once in one process (the `running` flag), and two servers at once (the advisory lock).
 */
const testPayoutRunPaysOnce = () =>
  withPayoutsLive(false, async () => {
    const now = futureRun();
    const slot = lastPayoutTime(now);

    const seller = await createPayableSeller(16101);
    await createReadyOrder(seller, 16111, 20000);
    await createReadyOrder(seller, 16112, 30000.5);
    const only = { sellerIds: [seller.id] };

    const [first, overlapping] = await Promise.all([
      payoutsService.runDuePayouts(now, only),
      payoutsService.runDuePayouts(now, only),
    ]);
    assert(first?.created.length === 1, `First run made ${first?.created.length} batches, expected 1`);
    assert(overlapping === null, 'A second run started while one was still running');

    // Later ticks in the same window (up to the next 6 pm) find nothing new.
    for (const at of [now, new Date(slot.getTime() + 60_000), new Date(slot.getTime() + DAY_MS - 60_000)]) {
      const again = await payoutsService.runDuePayouts(at, only);
      assert(again && again.created.length === 0, `A repeat run at ${at.toISOString()} made another batch`);
    }
    const batches = await batchesOf(seller.id);
    assert(batches.length === 1 && toNumber(batches[0].amount) === 50000.5 && batches[0].orderCount === 2, 'Repeat runs changed the batch');

    // Two servers run the same 6 pm at the same moment: still one batch.
    const other = await createPayableSeller(16102);
    await createReadyOrder(other, 16113, 15000);
    await createReadyOrder(other, 16114, 25000);
    const secondServer = secondPayoutsInstance();
    assert(secondServer.runDuePayouts !== payoutsService.runDuePayouts, 'Second server copy is the same module');
    const both = await Promise.all([
      payoutsService.runDuePayouts(now, { sellerIds: [other.id] }),
      secondServer.runDuePayouts(now, { sellerIds: [other.id] }),
    ]);
    assert(both.every(Boolean), 'Two servers: a run was skipped by the other server (they should both run)');
    const made = both.reduce((sum, r) => sum + (r?.created.length ?? 0), 0);
    const otherBatches = await batchesOf(other.id);
    assert(made === 1 && otherBatches.length === 1, `Two servers at once made ${otherBatches.length} batches (results say ${made})`);
    assert(otherBatches[0].orderCount === 2 && toNumber(otherBatches[0].amount) === 40000, 'Two servers split the orders across batches');
    await assertWalletUntouched(other);
  });

/**
 * Not live, our team settles by hand: Mark paid pays the orders once; Mark failed puts the orders
 * back to ready and the charges back to pending, and the next 6 pm makes a new batch for them.
 * The seller is told either way.
 */
const testPayoutSettledByHand = () =>
  withPayoutsLive(false, async () => {
    const now = futureRun();
    const admin = await createUser('admin', 16201, 0);
    const paidSeller = await createPayableSeller(16202);
    const paidOrder = await createReadyOrder(paidSeller, 16211, 45000);
    const failSeller = await createPayableSeller(16203);
    const failOrder = await createReadyOrder(failSeller, 16212, 60000);
    const charge = await createCharge(failSeller.id, 2000, 'Return rider', 1);

    const run = await payoutsService.runDuePayouts(now, { sellerIds: [paidSeller.id, failSeller.id] });
    assert(run?.created.length === 2, 'Expected one batch for each seller');
    const [paidBatch] = await batchesOf(paidSeller.id);
    const [failBatch] = await batchesOf(failSeller.id);
    assert(toNumber(failBatch.amount) === 58000, 'Charge not taken off the batch');

    const marked = await payoutsService.markPaidByTeam(admin.id, paidBatch.id, 'BANK-REF-0001');
    assert(marked.status === 'paid' && marked.bank_reference === 'BANK-REF-0001', 'Mark paid did not record the bank reference');
    const paid = await orderRow(paidOrder.id);
    assert(
      paid.payoutStatus === 'paid' && paid.payoutReference === paidBatch.reference && Boolean(paid.payoutPaidAt),
      'Mark paid did not pay the order'
    );
    let twice = '';
    try {
      await payoutsService.markPaidByTeam(admin.id, paidBatch.id, 'BANK-REF-0002');
    } catch (error) {
      if (error instanceof payoutsService.PayoutError && error.status === 409) twice = error.message;
    }
    assert(twice, 'A payout could be marked paid twice');
    const paidAgain = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: paidBatch.id } });
    assert(paidAgain.transferCode === 'BANK-REF-0001', 'Second Mark paid changed the payout');

    await payoutsService.markFailedByTeam(admin.id, failBatch.id, 'Account name does not match');
    const failedBatch = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: failBatch.id } });
    assert(failedBatch.status === 'failed' && failedBatch.failureReason === 'Account name does not match', 'Mark failed not recorded');
    const back = await orderRow(failOrder.id);
    assert(back.payoutStatus === 'ready' && !back.payoutBatchId, 'Failed payout did not put the order back to ready');
    const chargeBack = await prisma.sellerCharge.findUniqueOrThrow({ where: { id: charge.id } });
    assert(chargeBack.status === 'pending' && !chargeBack.payoutId, 'Failed payout did not put the charge back to pending');

    // The next 6 pm takes them again (and only them: the paid order stays paid).
    const next = await payoutsService.runDuePayouts(new Date(now.getTime() + DAY_MS), {
      sellerIds: [paidSeller.id, failSeller.id],
    });
    assert(next?.created.length === 1 && next.created[0].seller_id === failSeller.id, 'Next 6 pm did not retry only the failed payout');
    const retry = (await batchesOf(failSeller.id))[1];
    assert(retry && toNumber(retry.amount) === 58000 && retry.id !== failBatch.id, 'Retry batch has the wrong amount');
    assert((await orderRow(failOrder.id)).payoutBatchId === retry.id, 'Retried order not in the new batch');
    assert((await prisma.sellerCharge.findUniqueOrThrow({ where: { id: charge.id } })).payoutId === retry.id, 'Charge not retaken');

    const told = async (userId: string, title: string) =>
      (await prisma.notification.count({ where: { userId, title: { startsWith: title } } })) === 1;
    await waitFor(() => told(paidSeller.id, 'Payout sent'), 'Seller was not told the payout was sent');
    await waitFor(() => told(failSeller.id, "Payout didn't go through"), 'Seller was not told the payout failed');
    await assertWalletUntouched(paidSeller);
    await assertWalletUntouched(failSeller);
  });

/**
 * Payouts live (SELLER_PAYOUTS_LIVE=true; Paystack answered in-process): the run starts one
 * transfer per batch in whole kobo, a repeat run sends nothing more, staff can't mark it paid by
 * hand while Paystack has it, and the signed transfer.success webhook settles it once.
 */
const testPayoutRunLiveTransfers = () =>
  withPayoutsLive(true, async () => {
    const now = futureRun();
    const admin = await createUser('admin', 16301, 0);
    const seller = await createPayableSeller(16302);
    const a = await createReadyOrder(seller, 16311, 50000.14);
    const b = await createReadyOrder(seller, 16312, 32000.65);
    await createCharge(seller.id, 2000.5, 'Return rider', 1);
    const only = { sellerIds: [seller.id] };
    const recipientsBefore = paystackCallCount('/transferrecipient');

    const run = await payoutsService.runDuePayouts(now, only);
    assert(run?.created.length === 1 && run.sent === 1, `Live run: ${run?.created.length} batches, ${run?.sent} sent (expected 1, 1)`);
    const [batch] = await batchesOf(seller.id);
    assert(toNumber(batch.amount) === 80000.29, `Live batch amount ${toNumber(batch.amount)}, expected 80000.29`);

    const transfers = paystackCalls.filter(c => c.path === '/transfer' && c.body.reference === batch.reference.toLowerCase());
    assert(transfers.length === 1, `Expected one Paystack transfer, got ${transfers.length}`);
    // 80,000.29 × 100 is 8000028.999… in floating point: Paystack must get whole kobo.
    assert(transfers[0].body.amount === 8000029, `Transfer amount ${transfers[0].body.amount} kobo, expected 8000029`);
    const recipients = paystackCalls.filter(c => c.path === '/transferrecipient').slice(recipientsBefore);
    assert(
      recipients.length === 1 && recipients[0].body.account_number === '0000016302' && recipients[0].body.bank_code === '001',
      'Transfer recipient is not the seller’s saved account'
    );
    assert(String(transfers[0].body.recipient).startsWith('RCP_e2e_'), 'Transfer not sent to the recipient Paystack made');
    const sending = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: batch.id } });
    assert(sending.status === 'sending' && /^TRF_e2e_/.test(sending.transferCode || ''), `Transfer code not saved: ${sending.transferCode}`);

    const again = await payoutsService.runDuePayouts(now, only);
    assert(again?.created.length === 0 && again.sent === 0, 'A repeat live run made or sent another payout');
    assert(transfersFor(batch.reference) === 1, 'A repeat live run sent the transfer again');

    // Paystack has it (and hasn't said it's done): our team can't mark it paid by hand.
    let refused = false;
    try {
      await payoutsService.markPaidByTeam(admin.id, batch.id, 'BANK-REF-LIVE');
    } catch (error) {
      refused = error instanceof payoutsService.PayoutError && error.status === 409;
    }
    assert(refused, 'Staff could mark a payout paid while Paystack is sending it');

    const event = { reference: batch.reference.toLowerCase(), amount: 8000029, transfer_code: sending.transferCode, status: 'success' };
    assert((await postPaystackWebhook('transfer.success', event)) === 200, 'transfer.success webhook was not accepted');
    const paid = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: batch.id } });
    assert(paid.status === 'paid' && Boolean(paid.paidAt) && !paid.markedById, 'transfer.success did not settle the payout');
    for (const o of [a, b]) {
      const row = await orderRow(o.id);
      assert(row.payoutStatus === 'paid' && row.payoutReference === batch.reference, 'transfer.success did not pay the orders');
    }

    // Paystack retries the webhook: nothing changes.
    assert((await postPaystackWebhook('transfer.success', event)) === 200, 'Replayed webhook was not accepted');
    const replayed = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: batch.id } });
    assert(replayed.paidAt?.getTime() === paid.paidAt?.getTime() && replayed.status === 'paid', 'Replayed webhook changed the payout');
    assert(transfersFor(batch.reference) === 1, 'Settling sent another transfer');
    await assertWalletUntouched(seller);
  });

/**
 * Payouts live, things going wrong: Paystack refuses a transfer → the payout fails, orders and
 * charges go back for the next 6 pm (which sends it). A transfer stuck "starting" (the server died
 * mid-send) is checked with Paystack: never got it → sent again once; already paid → settled,
 * not sent again.
 */
const testPayoutRunLiveFailures = () =>
  withPayoutsLive(true, async () => {
    const now = futureRun();
    const refusedSeller = await createPayableSeller(16401);
    const refusedOrder = await createReadyOrder(refusedSeller, 16411, 70000);
    const charge = await createCharge(refusedSeller.id, 2000, 'Return rider', 1);

    paystackRefuses['/transfer'] = 'Your balance is not enough to fulfil this request';
    let run: payoutsService.PayoutRunResult | null;
    try {
      run = await payoutsService.runDuePayouts(now, { sellerIds: [refusedSeller.id] });
    } finally {
      delete paystackRefuses['/transfer'];
    }
    assert(run?.created.length === 1 && run.sent === 0, 'Refused transfer: expected one batch, none sent');
    const [failed] = await batchesOf(refusedSeller.id);
    assert(
      failed.status === 'failed' && failed.failureReason === 'Your balance is not enough to fulfil this request',
      `Refused transfer not failed with Paystack's reason: ${failed.status} ${failed.failureReason}`
    );
    const back = await orderRow(refusedOrder.id);
    assert(back.payoutStatus === 'ready' && !back.payoutBatchId, 'Refused transfer did not put the order back to ready');
    const chargeBack = await prisma.sellerCharge.findUniqueOrThrow({ where: { id: charge.id } });
    assert(chargeBack.status === 'pending' && !chargeBack.payoutId, 'Refused transfer did not put the charge back');

    const nextDay = new Date(now.getTime() + DAY_MS);
    const retry = await payoutsService.runDuePayouts(nextDay, { sellerIds: [refusedSeller.id] });
    assert(retry?.created.length === 1 && retry.sent === 1, 'Next 6 pm did not resend the refused payout');
    const resent = (await batchesOf(refusedSeller.id))[1];
    assert(resent && toNumber(resent.amount) === 68000 && transfersFor(resent.reference) === 1, 'Resent payout wrong');

    // Stuck "starting": the server died after claiming the batch, before Paystack answered.
    const stuckSeller = await createPayableSeller(16402);
    await createReadyOrder(stuckSeller, 16412, 25000);
    const doneSeller = await createPayableSeller(16403);
    const doneOrder = await createReadyOrder(doneSeller, 16413, 35000);
    await withPayoutsLive(false, () => payoutsService.runDuePayouts(now, { sellerIds: [stuckSeller.id, doneSeller.id] }));
    const [stuck] = await batchesOf(stuckSeller.id);
    const [done] = await batchesOf(doneSeller.id);
    await prisma.sellerPayout.updateMany({ where: { id: { in: [stuck.id, done.id] } }, data: { transferCode: 'starting' } });
    paystackTransferStatus[done.reference.toLowerCase()] = 'success';

    const later = new Date(nextDay.getTime() + 60 * 60_000); // well past the 10-minute stuck limit
    try {
      await payoutsService.runDuePayouts(later, { sellerIds: [] });
    } finally {
      delete paystackTransferStatus[done.reference.toLowerCase()];
    }
    const requeued = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: stuck.id } });
    assert(requeued.status === 'sending' && requeued.transferCode === 'queued', `Stuck transfer Paystack never got was not requeued: ${requeued.transferCode}`);
    assert(transfersFor(stuck.reference) === 0, 'Stuck transfer was sent before being requeued');
    const settled = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: done.id } });
    assert(settled.status === 'paid', `Stuck transfer Paystack says succeeded was not settled: ${settled.status}`);
    assert((await orderRow(doneOrder.id)).payoutStatus === 'paid', 'Settled stuck transfer did not pay the order');

    const tick = await payoutsService.runDuePayouts(later, { sellerIds: [] });
    assert(tick?.sent === 1 && transfersFor(stuck.reference) === 1, 'Requeued transfer was not sent exactly once');
    assert(transfersFor(done.reference) === 0, 'A transfer Paystack already paid was sent again');
    const final = await payoutsService.runDuePayouts(later, { sellerIds: [] });
    assert(final?.sent === 0 && transfersFor(stuck.reference) === 1, 'Requeued transfer was sent twice');
  });

/**
 * Chargebacks and failed refunds through the signed webhook route: recorded once on the payment,
 * an open chargeback holds the seller's payout and it can't be released until the bank decides.
 */
const testChargebackAndRefundEvents = async () => {
  const seller = await createPayableSeller(19001);
  const order = await createReadyOrder(seller, 19011, 45000);
  const reference = `CB-E2E-${Date.now()}`;
  await prisma.paymentTransaction.create({
    data: {
      userId: order.buyerId,
      paymentGateway: 'paystack',
      gatewayReference: reference,
      amount: 50000,
      status: 'success',
      metadata: { purpose: 'order_payment', order_id: order.id },
    },
  });
  const dispute = { id: 358950, status: 'awaiting-merchant-feedback', resolution: null, transaction: { reference } };
  const chargeback = async () =>
    ((await prisma.paymentTransaction.findUniqueOrThrow({ where: { gatewayReference: reference } })).metadata as any)
      ?.chargeback;

  assert((await postPaystackWebhook('charge.dispute.create', dispute)) === 200, 'Chargeback webhook was not accepted');
  assert((await orderRow(order.id)).payoutStatus === 'held', 'An open chargeback did not hold the ready payout');
  const opened = await chargeback();
  assert(opened?.outcome === 'open' && opened.payout_held === true, 'Chargeback was not recorded as open');

  // Paystack repeats it: nothing changes.
  assert((await postPaystackWebhook('charge.dispute.create', dispute)) === 200, 'Repeated chargeback was not accepted');
  assert((await chargeback())?.opened_at === opened.opened_at, 'A repeated chargeback was recorded again');

  // Can't be released by hand while it's open.
  let refused = false;
  try {
    await orderService.adminUpdateOrder(order.id, { payout_status: 'ready' });
  } catch {
    refused = true;
  }
  assert(refused, 'A payout held for an open chargeback was released');

  // The bank declines the claim on a delivered, confirmed order: the payout we held goes back to the run.
  await postPaystackWebhook('charge.dispute.resolve', { ...dispute, status: 'resolved', resolution: 'declined' });
  const won = await chargeback();
  assert(won?.outcome === 'won' && Boolean(won.resolved_at), 'Resolved chargeback was not recorded as won');
  assert(won.action === 'payout_released', `Won chargeback did not release the payout: ${won.action}`);
  assert((await orderRow(order.id)).payoutStatus === 'ready', 'Payout was not released after the chargeback was won');

  const chargebackOn = async (orderId: string, buyerId: string, tag: string) => {
    const ref = `CB-E2E-${tag}-${Date.now()}`;
    await prisma.paymentTransaction.create({
      data: { userId: buyerId, paymentGateway: 'paystack', gatewayReference: ref, amount: 50000, status: 'success', metadata: { purpose: 'order_payment', order_id: orderId } },
    });
    const d = { id: `${tag}-1`, status: 'awaiting-merchant-feedback', resolution: null, transaction: { reference: ref } };
    await postPaystackWebhook('charge.dispute.create', d);
    await postPaystackWebhook('charge.dispute.resolve', { ...d, status: 'resolved', resolution: 'merchant-accepted' });
    // Paystack repeats the resolve: nothing happens twice.
    await postPaystackWebhook('charge.dispute.resolve', { ...d, status: 'resolved', resolution: 'merchant-accepted' });
    return ((await prisma.paymentTransaction.findUniqueOrThrow({ where: { gatewayReference: ref } })).metadata as any)?.chargeback;
  };

  // Lost, but delivered and confirmed: we take the loss, the seller is paid, the buyer is suspended.
  const proven = await createReadyOrder(seller, 19021, 30000);
  const lostProven = await chargebackOn(proven.id, proven.buyerId, 'proven');
  assert(lostProven?.outcome === 'lost' && lostProven.action === 'absorbed', `Lost (proven) chargeback: ${lostProven?.action}`);
  const provenRow = await orderRow(proven.id);
  assert(provenRow.payoutStatus === 'ready' && provenRow.paymentStatus === 'paid', 'Lost (proven) chargeback changed the order or kept the payout held');
  const restrictions = await prisma.accountRestriction.findMany({ where: { userId: proven.buyerId, reason: 'chargeback' } });
  assert(restrictions.length === 1 && restrictions[0].status === 'active', 'Buyer was not suspended exactly once after a lost chargeback');
  assert((await prisma.user.findUniqueOrThrow({ where: { id: proven.buyerId } })).isActive === false, 'Suspended buyer is still active');

  // Lost, and the item never reached the buyer: order refunded (no wallet credit), cancelled, seller not paid.
  const atHub = await createReadyOrder(seller, 19031, 30000, 'pending');
  await prisma.order.update({ where: { id: atHub.id }, data: { fulfillmentStatus: 'received_by_backoffice', buyerConfirmedAt: null } });
  const walletBefore = await walletBalance(atHub.buyerId);
  const lostAtHub = await chargebackOn(atHub.id, atHub.buyerId, 'athub');
  assert(lostAtHub?.action === 'order_refunded', `Lost (not delivered) chargeback: ${lostAtHub?.action}`);
  const hubRow = await orderRow(atHub.id);
  assert(
    hubRow.paymentStatus === 'refunded' && hubRow.fulfillmentStatus === 'cancelled' && hubRow.payoutStatus === 'held',
    `Lost (not delivered) chargeback left ${hubRow.paymentStatus}/${hubRow.fulfillmentStatus}/${hubRow.payoutStatus}`
  );
  assert((await walletBalance(atHub.buyerId)) === walletBefore, 'A lost chargeback also credited the buyer’s wallet');
  assert(
    (await prisma.accountRestriction.count({ where: { userId: atHub.buyerId } })) === 0,
    'A buyer whose item never arrived was suspended'
  );

  // A refund Paystack couldn't send: recorded on the payment, once.
  const refundRef = `RF-E2E-${Date.now()}`;
  await prisma.paymentTransaction.create({
    data: { paymentGateway: 'paystack', gatewayReference: refundRef, amount: 20000, status: 'success', metadata: { purpose: 'order_payment' } },
  });
  for (let i = 0; i < 2; i++) {
    assert(
      (await postPaystackWebhook('refund.failed', { status: 'failed', transaction_reference: refundRef, id: 77 })) === 200,
      'Refund webhook was not accepted'
    );
  }
  const failed = ((await prisma.paymentTransaction.findUniqueOrThrow({ where: { gatewayReference: refundRef } })).metadata as any)
    ?.refund_event;
  assert(failed?.status === 'failed' && failed.refund_id === '77', 'Failed refund was not recorded');
};

/**
 * Admin "mark refunded" (or cancel) on a card-paid order: the money goes back to the card through
 * Paystack, once, never to the wallet. If Paystack refuses, nothing changes and it can be retried.
 */
const testAdminRefundGoesBackToCard = async () => {
  const fixture = await createOrderFixture(1951, {
    buyerBalance: 0,
    totalAmount: 70000,
    paymentStatus: 'paid',
    fulfillmentStatus: 'processing',
  });
  const reference = `CARD-E2E-${Date.now()}`;
  const row = await orderPaymentRow(fixture.buyer.id, fixture.orderId, fixture.orderNumber, 70000, reference);
  await prisma.paymentTransaction.update({ where: { id: row.id }, data: { status: 'success' } });

  // Paystack refuses first: nothing refunded, nothing changed, claim released.
  const real = (paystackService as any).refundTransaction;
  (paystackService as any).refundTransaction = async () => {
    throw new Error('Paystack is down');
  };
  let refused = false;
  try {
    await orderService.adminUpdateOrder(fixture.orderId, { payment_status: 'refunded' });
  } catch {
    refused = true;
  } finally {
    (paystackService as any).refundTransaction = real;
  }
  assert(refused, 'A refused card refund still went through');
  assert((await orderRow(fixture.orderId)).paymentStatus === 'paid', 'A refused card refund changed the order');
  const afterRefused = (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: row.id } })).metadata as any;
  assert(!afterRefused?.card_refund, 'A refused card refund kept its claim');

  // Then it works: back to the card, once, nothing in the wallet.
  const before = stubbedRefunds.length;
  await orderService.adminUpdateOrder(fixture.orderId, { payment_status: 'refunded' });
  await orderService.adminUpdateOrder(fixture.orderId, { payment_status: 'refunded' });
  assert(stubbedRefunds.length === before + 1 && stubbedRefunds[before] === reference, 'Card refund was not started exactly once');
  assert((await orderRow(fixture.orderId)).paymentStatus === 'refunded', 'Card refund did not mark the order refunded');
  assert((await walletBalance(fixture.buyer.id)) === 0, 'A card payer was refunded to the wallet');
  assert(
    (await walletTransactionCount(fixture.buyer.walletId, 'refund', fixture.orderNumber)) === 0,
    'A card refund wrote a wallet refund row'
  );
  const meta = (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: row.id } })).metadata as any;
  assert(meta?.card_refund?.status === 'started' && String(meta.card_refund.reference).startsWith('PSR-'), 'Card refund was not recorded');
};

/**
 * Admin Cancel with bids (owner's rule): a second admin approves; then every ₦1,000 hold is
 * released (with its ledger row), auto-bids stop, no bid can land, and the seller strike applies.
 * Without bids it cancels at once.
 */
const testAdminCancelWithBids = async () => {
  const auctionCancel = await import('../services/admin/auctionCancel.service');
  const adminA = await createUser('admin', 19601, 0);
  const adminB = await createUser('admin', 19602, 0);
  const { auctionId, seller } = await createLiveAuction(1961);
  const a = await createUser('bidder', 19641, 5000);
  const b = await createUser('bidder', 19642, 5000);
  await biddingService.placeBid(a.id, { auction_id: auctionId, amount: 10500 });
  await biddingService.placeBid(b.id, { auction_id: auctionId, amount: 11000 });

  // A reason is required.
  let noReason = false;
  try {
    await auctionCancel.requestCancel(adminA.id, auctionId, {});
  } catch {
    noReason = true;
  }
  assert(noReason, 'A cancel without a reason went through');

  const asked = await auctionCancel.requestCancel(adminA.id, auctionId, { reason: 'wrong_listing', seller_fault: true });
  assert(asked.status === 'pending', 'A cancel with bids did not wait for a second admin');
  assert((await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } })).status === 'active', 'A pending cancel changed the auction');

  let selfApproved = false;
  try {
    await auctionCancel.approveCancel(adminA.id, auctionId);
    selfApproved = true;
  } catch {
    /* expected */
  }
  assert(!selfApproved, 'An admin approved their own cancel');

  const done = await auctionCancel.approveCancel(adminB.id, auctionId);
  assert(done.status === 'cancelled', 'Approved cancel did not cancel');
  assert((await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } })).status === 'cancelled', 'Auction is not cancelled');
  const holds = await prisma.bidHold.findMany({ where: { bid: { auctionId } } });
  assert(holds.length > 0 && holds.every(h => h.status === 'released'), 'Cancel left a ₦1,000 hold held');
  assert((await walletTransactionCount(a.walletId, 'bid_release')) === 1, "Bidder A's release has no ledger row");
  assert((await walletTransactionCount(b.walletId, 'bid_release')) === 1, "Bidder B's release has no ledger row");

  let lateBid = false;
  try {
    await biddingService.placeBid(a.id, { auction_id: auctionId, amount: 12000 });
    lateBid = true;
  } catch {
    /* expected */
  }
  assert(!lateBid, 'A bid landed on a cancelled auction');

  const strike = await prisma.accountRestriction.findFirst({ where: { userId: seller.id, kind: 'pause_listings', status: 'active' } });
  assert(strike?.until && strike.until.getTime() > Date.now() + 6 * 24 * 3600_000, "Seller's 7-day strike was not applied");

  // No bids: one admin, at once.
  const quiet = await createLiveAuction(1962);
  const now = await auctionCancel.requestCancel(adminA.id, quiet.auctionId, { reason: 'seller_cant_sell' });
  assert(now.status === 'cancelled', 'A cancel without bids waited for approval');
};

/**
 * Cases (owner's rule): a buyer reports a problem within 48 hours of delivery and not after
 * confirming; a refund that lands after the seller was paid becomes one charge on their payouts.
 */
const testCaseWindowAndClawback = async () => {
  const caseService = await import('../services/buyer/case.service');
  const seller = await createPayableSeller(19701);
  const admin = await createUser('admin', 19702, 0);

  // Delivered 49 hours ago, not confirmed: too late.
  const late = await createReadyOrder(seller, 19711, 40000, 'pending');
  await prisma.orderEvent.deleteMany({ where: { orderId: late.id, kind: 'fulfillment', status: 'delivered' } });
  await prisma.orderEvent.create({
    data: { orderId: late.id, kind: 'fulfillment', status: 'delivered', createdAt: new Date(Date.now() - 49 * 3600_000) },
  });
  let lateRefused = false;
  try {
    await orderService.createDispute(late.id, late.buyerId, 'item_not_as_described', 'Screen has a crack the listing did not show.');
  } catch (e) {
    lateRefused = e instanceof orderService.CaseWindowError;
  }
  assert(lateRefused, 'A case was opened after the 48-hour window');

  // Confirmed already: refused.
  const confirmed = await createReadyOrder(seller, 19721, 40000);
  let confirmedRefused = false;
  try {
    await orderService.createDispute(confirmed.id, confirmed.buyerId, 'item_not_as_described', 'Battery drains in an hour after confirming.');
  } catch (e) {
    confirmedRefused = e instanceof orderService.CaseWindowError;
  }
  assert(confirmedRefused, 'A case was opened after the buyer confirmed');

  // Within the window: opens and holds the payout.
  const fresh = await createReadyOrder(seller, 19731, 40000, 'pending');
  const opened = await orderService.createDispute(fresh.id, fresh.buyerId, 'item_not_as_described', 'Face ID does not work at all.');
  assert((opened as any)?.id, 'A case within the window was refused');
  assert((await orderRow(fresh.id)).payoutStatus === 'held', 'An open case did not hold the payout');

  // Refund after the seller was paid: one charge, payout stays paid.
  const paid = await createReadyOrder(seller, 19741, 40000);
  const dispute = await prisma.dispute.create({
    data: { orderId: paid.id, raisedBy: paid.buyerId, disputeType: 'item_not_as_described', description: 'Clawback E2E case', status: 'open' },
  });
  await prisma.order.update({
    where: { id: paid.id },
    data: { payoutStatus: 'paid', payoutPaidAt: new Date(), payoutReference: 'MANUAL-E2E' },
  });
  await caseService.decide(admin.id, dispute.id, 'refund', 'The hub found the screen was replaced.');
  await caseService.startReturn(paid.buyerId, dispute.id, 'dropoff');
  await caseService.markReturnReceived(dispute.id);
  await caseService.markReturnReceived(dispute.id);
  const charges = await prisma.sellerCharge.findMany({ where: { disputeId: dispute.id } });
  assert(
    charges.length === 1 && charges[0].status === 'pending' && Number(charges[0].amount) === 40000,
    `Refund after payout did not make exactly one 40,000 charge (${charges.length})`
  );
  const after = await orderRow(paid.id);
  assert(after.paymentStatus === 'refunded' && after.payoutStatus === 'paid', 'Refund after payout hid that the seller was paid');
};

/** Admin Pause / Resume / Add 1 hour / End now (owner's rule): under the lock; second admin with bids. */
const testAdminAuctionActions = async () => {
  const actions = await import('../services/admin/auctionCancel.service');
  const adminA = await createUser('admin', 19801, 0);
  const adminB = await createUser('admin', 19802, 0);
  const { auctionId } = await createLiveAuction(1981, { endsInMs: 2 * 3600_000 });
  const bidder = await createUser('bidder', 19841, 5000);
  await biddingService.placeBid(bidder.id, { auction_id: auctionId, amount: 10500 });

  // Pause with bids: waits, then pauses keeping the time left; no bids while paused.
  const asked = await actions.requestAction(adminA.id, auctionId, { action: 'pause', reason: 'checking_listing' });
  assert(asked.status === 'pending', 'Pause with bids did not wait for a second admin');
  await actions.approveCancel(adminB.id, auctionId);
  const paused = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert(paused.status === 'paused', 'Approved pause did not pause');
  let pausedBid = false;
  try {
    await biddingService.placeBid(bidder.id, { auction_id: auctionId, amount: 11000 });
    pausedBid = true;
  } catch {
    /* expected */
  }
  assert(!pausedBid, 'A bid landed on a paused auction');

  // Resume: one admin, the time it had left (about 2 hours).
  await actions.resumeAuction(adminA.id, auctionId);
  const resumed = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  const left = resumed.endTime.getTime() - Date.now();
  assert(resumed.status === 'active' && left > 110 * 60_000 && left <= 121 * 60_000, `Resume gave back ${Math.round(left / 60_000)} minutes`);

  // End now with bids: waits, then the end time is now and the normal end makes the order.
  await actions.requestAction(adminB.id, auctionId, { action: 'end_now', reason: 'technical_problem' });
  await actions.approveCancel(adminA.id, auctionId);
  const due = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert(due.endTime.getTime() <= Date.now() + 1000, 'End now did not move the end time');
  const ended = await biddingService.endAuction(auctionId, (tx, winnerId, finalPrice) =>
    orderService.createOrderFromAuctionInTx(tx, auctionId, winnerId, finalPrice)
  );
  assert(ended.winnerId === bidder.id && ended.won?.buyer_id === bidder.id, 'Ended-now auction did not go to the highest bidder');

  // Add 1 hour without bids: at once.
  const quiet = await createLiveAuction(1982, { endsInMs: 3600_000 });
  const before = (await prisma.auction.findUniqueOrThrow({ where: { id: quiet.auctionId } })).endTime.getTime();
  const added = await actions.requestAction(adminA.id, quiet.auctionId, { action: 'add_hour', reason: 'seller_request' });
  assert(added.status === 'done', 'Add 1 hour without bids waited for approval');
  const after = (await prisma.auction.findUniqueOrThrow({ where: { id: quiet.auctionId } })).endTime.getTime();
  assert(after - before === 3600_000, 'Add 1 hour did not add exactly an hour');
};

/** Auto-bids answer a rival bid one step above it, up to the maximum, and stop there. */
const testAutoBids = async () => {
  const autoBids = await import('../services/buyer/autobid.service');
  const { auctionId } = await createLiveAuction(1991);
  const proxy = await createUser('bidder', 19951, 5000);
  const rival = await createUser('bidder', 19952, 5000);

  // Setting it on an auction nobody has bid on opens at the first step (10,500).
  await autoBids.setAutoBid(proxy.id, auctionId, 12000);
  const opened = await prisma.bid.findFirstOrThrow({ where: { auctionId, isWinning: true } });
  assert(opened.bidderId === proxy.id && toNumber(opened.amount) === 10500, `Auto-bid opened at ${toNumber(opened.amount)}`);
  await biddingService.placeBid(rival.id, { auction_id: auctionId, amount: 11000 });
  await autoBids.resolveAutoBids(auctionId); // what the bid route does after every bid
  const leading = await prisma.bid.findFirstOrThrow({ where: { auctionId, isWinning: true } });
  assert(leading.bidderId === proxy.id && toNumber(leading.amount) === 11500, `Auto-bid answered with ${toNumber(leading.amount)} by ${leading.bidderId === proxy.id ? 'the proxy' : 'the rival'}`);

  // Above the maximum: the auto-bid can't answer and the rival leads.
  await biddingService.placeBid(rival.id, { auction_id: auctionId, amount: 12500 });
  await autoBids.resolveAutoBids(auctionId);
  const after = await prisma.bid.findFirstOrThrow({ where: { auctionId, isWinning: true } });
  assert(after.bidderId === rival.id && toNumber(after.amount) === 12500, 'A rival bid above the auto-bid maximum did not lead');
  const proxyBids = await prisma.bid.findMany({ where: { auctionId, bidderId: proxy.id } });
  assert(proxyBids.every(b => toNumber(b.amount) <= 12000), 'An auto-bid went above its maximum');
  const holds = await prisma.bidHold.count({ where: { bid: { auctionId, bidderId: proxy.id }, status: 'held' } });
  assert(holds === 1, `The auto-bidder holds ${holds} commitments on one auction (expected 1)`);
};

/** A failed hub check paid by card: the refund goes back to the card through Paystack, once. */
const testHubRefundToCard = async () => {
  const seller = await createPayableSeller(19961);
  const order = await createReadyOrder(seller, 19971, 30000, 'pending');
  await prisma.order.update({
    where: { id: order.id },
    data: {
      fulfillmentStatus: 'received_by_backoffice',
      buyerConfirmedAt: null,
      inspection: { checks: [], total: 7, passed: 5, at: new Date().toISOString() },
    },
  });
  const reference = `HUB-E2E-${Date.now()}`;
  await prisma.paymentTransaction.create({
    data: { userId: order.buyerId, paymentGateway: 'paystack', gatewayReference: reference, amount: 35000, status: 'success', metadata: { purpose: 'order_payment', order_id: order.id } },
  });
  const hub = await import('../services/seller/hub.service');
  const before = stubbedRefunds.length;
  const walletBefore = await walletBalance(order.buyerId);
  await hub.chooseAfterFailedCheck(seller.id, order.id, { choice: 'collect' });
  await hub.chooseAfterFailedCheck(seller.id, order.id, { choice: 'collect' });
  assert(stubbedRefunds.length === before + 1 && stubbedRefunds[before] === reference, 'Hub refund to card was not started exactly once');
  const row = await orderRow(order.id);
  assert(row.paymentStatus === 'refunded' && row.payoutStatus === 'held', `Hub refund left ${row.paymentStatus}/${row.payoutStatus}`);
  assert((await walletBalance(order.buyerId)) === walletBefore, 'A card payer’s hub refund went to the wallet');
};

/** transfer.reversed after transfer.success: the payout fails, its orders go back, the next run pays once. */
const testPayoutReversedAfterSuccess = () =>
  withPayoutsLive(true, async () => {
    const now = futureRun();
    const seller = await createPayableSeller(19981);
    const order = await createReadyOrder(seller, 19991, 40000);
    const only = { sellerIds: [seller.id] };
    await payoutsService.runDuePayouts(now, only);
    const [batch] = await batchesOf(seller.id);
    const sending = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: batch.id } });
    const event = { reference: batch.reference.toLowerCase(), amount: 4000000, transfer_code: sending.transferCode, status: 'success' };
    await postPaystackWebhook('transfer.success', event);
    assert((await orderRow(order.id)).payoutStatus === 'paid', 'transfer.success did not pay the order');

    await postPaystackWebhook('transfer.reversed', { ...event, status: 'reversed', gateway_response: 'Account closed' });
    const reversed = await prisma.sellerPayout.findUniqueOrThrow({ where: { id: batch.id } });
    assert(reversed.status === 'failed' && !reversed.paidAt, `Reversed payout is ${reversed.status}`);
    const back = await orderRow(order.id);
    assert(back.payoutStatus === 'ready' && !back.payoutBatchId, `Reversed payout left the order ${back.payoutStatus}`);

    const nextDay = new Date(now.getTime() + 24 * 3600_000);
    await payoutsService.runDuePayouts(nextDay, only);
    await payoutsService.runDuePayouts(nextDay, only);
    const batches = await batchesOf(seller.id);
    assert(batches.length === 2, `After a reversal the next run made ${batches.length - 1} new payout(s), expected 1`);
    await assertWalletUntouched(seller);
  });

/** A saved-card payment of a total with kobo charges Paystack whole kobo. */
const testSavedCardChargesWholeKobo = async () => {
  const fixture = await createOrderFixture(1993, { buyerBalance: 1000, totalAmount: 53600.55 });
  const card = await prisma.savedCard.create({
    data: {
      userId: fixture.buyer.id,
      authorizationCode: 'AUTH_e2e_kobo',
      signature: 'SIG_e2e_kobo',
      email: 'kobo-card@example.com',
      brand: 'visa',
      last4: '4081',
      expMonth: '12',
      expYear: '2030',
    },
  });
  const res = await apiPost(`/me/orders/${fixture.orderId}/pay-with-card`, fixture.buyer, { key: newKey(), body: { card_id: card.id } });
  assert(res.status === 200, `Saved-card payment failed: ${res.status} ${res.text}`);
  const charge = paystackCalls.filter(c => c.path === '/transaction/charge_authorization' && c.body.metadata?.order_id === fixture.orderId);
  assert(charge.length === 1 && charge[0].body.amount === 5360055, `Saved-card charge was ${charge[0]?.body.amount} kobo, expected 5360055`);
};

/* ---------------- Bidding: commitment, relist, fraud, anti-snipe, batched release, cost ---------------- */

const overdue = () => new Date(Date.now() - 60 * 1000);

/**
 * Buy-now takes the ₦1,000 commitment like a bid (owner, 2026-12-02): refused without ₦1,000
 * free, a hold + ledger row when it goes through, the earlier bidder's hold released with its own
 * row. Not paying in time: ₦1,000 kept, ₦5,000 fee, the 3rd miss in 90 days pauses bidding, and
 * with nobody after a buy-now the listing goes back to the seller, who can relist it.
 */
const testBuyNowCommitmentMissAndRelist = async () => {
  const { seller, gadgetId, auctionId } = await createLiveAuction(2101, { buyNowPrice: 60000 });
  const earlier = await createUser('bidder', 21012, 5000);
  const buyer = await createUser('bidder', 21013, 500);
  await biddingService.placeBid(earlier.id, { auction_id: auctionId, amount: 10500 });

  // ₦500 free: refused, nothing changes.
  let refused = '';
  try {
    await biddingService.buyNow(buyer.id, auctionId, (tx, won) =>
      orderService.createOrderFromAuctionInTx(tx, auctionId, buyer.id, won.amount)
    );
  } catch (error) {
    refused = (error as Error).message;
  }
  assert(/at least ₦1,?000 available in your wallet to buy now/.test(refused), `Buy-now without ₦1,000 free: "${refused}"`);
  const still = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
  assert(still.status === 'active' && !still.winnerId, 'A refused buy-now changed the auction');

  // Two earlier misses (fees paid): this one will be the third in 90 days.
  for (const days of [40, 10]) {
    await prisma.missedPayment.create({
      data: {
        userId: buyer.id,
        orderNumber: `MISS-BN-${days}-${Date.now()}`,
        gadgetTitle: 'Earlier miss',
        winningBid: 40000,
        forfeitedAmount: BID_COMMITMENT_AMOUNT,
        feeAmount: BID_DEFAULT_PENALTY_AMOUNT,
        feePaidAt: new Date(Date.now() - (days - 1) * DAY_MS),
        createdAt: new Date(Date.now() - days * DAY_MS),
      },
    });
  }
  await prisma.wallet.update({ where: { id: buyer.walletId }, data: { balance: BID_COMMITMENT_AMOUNT } });
  const { bid, after: made } = await biddingService.buyNow(buyer.id, auctionId, (tx, won) =>
    orderService.createOrderFromAuctionInTx(tx, auctionId, buyer.id, won.amount)
  );
  assert(made?.id, 'Buy-now made no order');
  const order = made!;
  const won = await prisma.bid.findUniqueOrThrow({ where: { id: bid.id }, include: { bidHold: true } });
  assert(won.isBuyNow === true && won.status === 'won', 'Buy-now bid is not marked as buy-now');
  assert(won.bidHold?.status === 'held' && toNumber(won.bidHold.amount) === BID_COMMITMENT_AMOUNT, 'Buy-now holds no ₦1,000');
  assert((await walletTransactionCount(buyer.walletId, 'bid_hold')) === 1, 'Buy-now hold has no ledger row');
  const earlierHold = await prisma.bidHold.findFirstOrThrow({ where: { walletId: earlier.walletId } });
  assert(earlierHold.status === 'released', "The earlier bidder's hold wasn't released by the buy-now");
  assert((await walletTransactionCount(earlier.walletId, 'bid_release')) === 1, "The earlier bidder's release has no ledger row");

  // 24 hours pass without payment.
  await prisma.order.update({ where: { id: order.id }, data: { paymentDueAt: overdue() } });
  await orderService.expirePendingOrders();

  const [missed, buyerRow, wallet, hold, saved, auction, gadget, earlierBid] = await Promise.all([
    prisma.missedPayment.findFirstOrThrow({ where: { userId: buyer.id, orderId: order.id } }),
    prisma.user.findUniqueOrThrow({ where: { id: buyer.id } }),
    prisma.wallet.findUniqueOrThrow({ where: { id: buyer.walletId } }),
    prisma.bidHold.findUniqueOrThrow({ where: { id: won.bidHold!.id } }),
    prisma.order.findUniqueOrThrow({ where: { id: order.id } }),
    prisma.auction.findUniqueOrThrow({ where: { id: auctionId } }),
    prisma.gadget.findUniqueOrThrow({ where: { id: gadgetId } }),
    prisma.bid.findFirstOrThrow({ where: { auctionId, bidderId: earlier.id } }),
  ]);
  assert(toNumber(missed.feeAmount) === BID_DEFAULT_PENALTY_AMOUNT && !missed.feePaidAt, 'Missed buy-now has no unpaid ₦5,000 fee');
  assert(toNumber(missed.forfeitedAmount) === BID_COMMITMENT_AMOUNT, 'Missed buy-now did not keep the ₦1,000');
  assert(hold.status === 'charged' && toNumber(wallet.balance) === 0, 'Buy-now commitment was not kept');
  assert(Boolean(buyerRow.biddingPausedUntil && buyerRow.biddingPausedUntil > new Date()), 'Third miss (a buy-now) did not pause bidding');
  assert(saved.fulfillmentStatus === 'cancelled' && saved.buyerId === buyer.id, 'Unpaid buy-now order was not cancelled');
  assert(earlierBid.status !== 'won' && !saved.offerExpiresAt, 'An unpaid buy-now was offered to an earlier bidder');
  assert(auction.status === 'ended' && auction.winnerId === null, 'Unpaid buy-now auction still has a winner');
  assert(gadget.status === 'approved', `Unpaid buy-now left the gadget "${gadget.status}" (should be back with the seller)`);

  // The seller can put it up again, and was told.
  const relisted = await auctionService.relistAuction(seller.id, auctionId);
  assert(relisted.status === 'active' && relisted.gadget_id === gadgetId, 'Seller could not relist after an unpaid buy-now');
  await waitFor(
    async () =>
      (await prisma.notification.count({ where: { userId: seller.id, title: "The buyer didn't pay" } })) === 1,
    'Seller was not told the listing is back'
  );
};

/**
 * A normal auction whose winner doesn't pay and nobody else bid: back to the seller to relist.
 * Same when the second-chance offer is turned down and nobody is left.
 */
const testNoNextBidderGoesBackToSeller = async () => {
  const alone = await createOrderFixture(2201, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 75000,
    createdAt: new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000),
  });
  await orderService.expirePendingOrders();
  const [order, auction] = await Promise.all([
    prisma.order.findUniqueOrThrow({ where: { id: alone.orderId } }),
    prisma.auction.findUniqueOrThrow({ where: { id: alone.auctionId }, include: { gadget: true } }),
  ]);
  assert(order.fulfillmentStatus === 'cancelled', 'Unpaid order with no next bidder was not cancelled');
  assert(auction.winnerId === null && auction.gadget?.status === 'approved', 'No-next-bidder sale stayed "sold"');
  const relisted = await auctionService.relistAuction(alone.seller.id, alone.auctionId);
  assert(relisted.status === 'active', 'Seller could not relist after the winner did not pay');

  // Winner misses, second bidder is offered it and says no: nobody left → back to the seller.
  const passed = await createOrderFixture(2202, {
    buyerBalance: BID_COMMITMENT_AMOUNT,
    totalAmount: 82000,
    secondBidAmount: 80000,
    createdAt: new Date(Date.now() - (BID_PAYMENT_DEADLINE_HOURS + 1) * 60 * 60 * 1000),
  });
  await orderService.expirePendingOrders();
  await orderService.declineSecondChance(passed.orderId, passed.secondBuyer!.id);
  const after = await prisma.auction.findUniqueOrThrow({ where: { id: passed.auctionId }, include: { gadget: true } });
  assert(after.winnerId === null && after.gadget?.status === 'approved', 'Declined last offer left the gadget sold');
  const again = await auctionService.relistAuction(passed.seller.id, passed.auctionId);
  assert(again.status === 'active', 'Seller could not relist after every bidder passed');
};

/**
 * Fraud (owner, 2026-12-02): a bid or buy-now from an account on the seller's phone (recorded,
 * or this request's X-Device-Id) or with the seller's saved card is refused; accounts sharing a
 * phone are flagged for admins.
 */
const testSameDeviceAsSellerRefused = async () => {
  const { seller, auctionId } = await createLiveAuction(2301, { buyNowPrice: 50000 });
  const shill = await createUser('bidder', 23012, 5000);
  const honest = await createUser('bidder', 23013, 5000);
  const phone = `e2e-install-${crypto.randomUUID()}`;
  const hash = hashDeviceId(phone);

  // The seller uses the app on this phone.
  await recordDevice(seller.id, hash);
  // Over HTTP, from that phone, on an account we've never seen on it: refused.
  const viaApi = await apiPost('/bids', shill, { body: { auction_id: auctionId, amount: 10500 }, headers: { 'X-Device-Id': phone } });
  assert(viaApi.status === 403 && viaApi.body?.code === 'SAME_DEVICE_AS_SELLER', `Bid from the seller's phone got ${viaApi.status} ${viaApi.text}`);
  assert(/same phone/.test(viaApi.body?.error ?? ''), 'Same-phone refusal has no plain message');
  assert((await prisma.bid.count({ where: { auctionId } })) === 0, "A bid from the seller's phone was placed");

  // That request's X-Device-Id was recorded for the account (rememberDevice, in the background)...
  await waitFor(
    async () => (await prisma.userDevice.count({ where: { userId: shill.id, deviceHash: hash } })) === 1,
    "The request's phone was not recorded for the account"
  );
  // ...so it's refused from anywhere now (no header, auto-bids), buy-now too.
  const code = async (p: Promise<unknown>) =>
    p.then(
      () => 'placed',
      e => (e instanceof biddingService.BiddingBlockedError ? e.code : (e as Error).message)
    );
  assert((await code(biddingService.placeBid(shill.id, { auction_id: auctionId, amount: 10500 }))) === 'SAME_DEVICE_AS_SELLER', 'Recorded shill phone was not refused');
  assert((await code(biddingService.buyNow(shill.id, auctionId))) === 'SAME_DEVICE_AS_SELLER', "Buy-now from the seller's phone was not refused");

  // Flagged for admins on both accounts (not blocked anywhere else).
  await waitFor(async () => {
    const flags = await prisma.userRiskFlag.findMany({ where: { userId: { in: [seller.id, shill.id] }, flagType: 'shared_device' } });
    return flags.length === 2;
  }, 'Accounts sharing a phone were not flagged for admins');

  // The seller's saved card on another account: refused too.
  const signature = `SIG_e2e_${crypto.randomUUID().slice(0, 8)}`;
  const card = (userId: string, n: number) =>
    prisma.savedCard.create({
      data: { userId, authorizationCode: `AUTH_e2e_${n}`, signature, email: `card-${n}@example.test`, brand: 'visa', last4: '4081', expMonth: '12', expYear: '2030' },
    });
  const cardShill = await createUser('bidder', 23014, 5000);
  await card(seller.id, 1);
  await card(cardShill.id, 2);
  assert((await code(biddingService.placeBid(cardShill.id, { auction_id: auctionId, amount: 10500 }))) === 'SAME_CARD_AS_SELLER', "Bid with the seller's card was not refused");

  // Anyone else bids as normal.
  await biddingService.placeBid(honest.id, { auction_id: auctionId, amount: 10500 }, { deviceHash: hashDeviceId(`other-${crypto.randomUUID()}`) });
  assert((await prisma.bid.count({ where: { auctionId } })) === 1, 'An ordinary bidder was refused');
};

// socket.io-client is a dependency of the admin dashboard and the app, not the backend: load the
// installed copy from the admin dashboard (as the multi-instance proof does; no new dependency).
type ClientSocket = {
  on(event: string, cb: (...args: any[]) => void): unknown;
  onAny(cb: (event: string, ...args: any[]) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
  disconnect(): unknown;
};
const socketClient = () =>
  createRequire(path.resolve(__dirname, '../../../admin-dashboard/package.json'))('socket.io-client') as {
    io: (url: string, opts: Record<string, unknown>) => ClientSocket;
  };

/**
 * Anti-snipe: a bid in the last 5 minutes moves the end to 5 minutes after the bid (not the old
 * end + 5), and everyone watching gets auction:extended (and the new end on bid:placed).
 */
const testAntiSnipeFromBidTime = async () => {
  const { auctionId } = await createLiveAuction(2401, { endsInMs: 2 * 60 * 1000 });
  const watcher = await createUser('bidder', 24012, 5000);
  const late = await createUser('bidder', 24013, 5000);
  const before = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });

  const base = await startApi();
  const origin = base.replace(/\/api\/.*$/, '');
  const token = generateAccessToken({ user_id: watcher.id, phone_number: '+2348000000000', role: 'bidder' });
  const received: Array<{ event: string; data: any }> = [];
  const socket = await new Promise<ClientSocket>((resolve, reject) => {
    const s = socketClient().io(origin, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 5000 });
    s.onAny((event: string, data: unknown) => received.push({ event, data }));
    s.on('connect', () => resolve(s));
    s.on('connect_error', (err: Error) => reject(err));
  });
  try {
    socket.emit('auction:join', auctionId);
    await waitFor(async () => received.some(r => r.event === 'auction:state'), 'Watcher never joined the auction room');

    const bidAt = Date.now();
    const reply = await apiPost('/bids', late, { body: { auction_id: auctionId, amount: 10500 } });
    assert(reply.status === 201, `Late bid failed: ${reply.status} ${reply.text}`);
    const after = await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } });
    const end = after.endTime.getTime();
    assert(end >= bidAt + 5 * 60 * 1000 - 1000 && end <= Date.now() + 5 * 60 * 1000 + 1000, `Late bid moved the end to ${after.endTime.toISOString()}, not bid time + 5 min`);
    assert(end < before.endTime.getTime() + 5 * 60 * 1000 - 30 * 1000, 'End was extended from the old end time, not from the bid');

    await waitFor(async () => received.some(r => r.event === 'auction:extended'), 'No auction:extended reached the watcher');
    const ext = received.find(r => r.event === 'auction:extended')!.data;
    assert(ext.auctionId === auctionId && new Date(ext.newEndTime).getTime() === end, 'auction:extended carried the wrong end time');
    const placed = received.find(r => r.event === 'bid:placed')?.data;
    assert(placed && new Date(placed.endTime).getTime() === end && placed.totalBids === 1, 'bid:placed lacks the new end time or count');

    // An early bid leaves the end alone and sends no extension.
    const { auctionId: early } = await createLiveAuction(2402, { endsInMs: 30 * 60 * 1000 });
    const earlyBefore = await prisma.auction.findUniqueOrThrow({ where: { id: early } });
    await biddingService.placeBid(late.id, { auction_id: early, amount: 10500 });
    const earlyAfter = await prisma.auction.findUniqueOrThrow({ where: { id: early } });
    assert(earlyAfter.endTime.getTime() === earlyBefore.endTime.getTime(), 'An early bid moved the end time');
  } finally {
    socket.disconnect();
  }
};

/**
 * endAuction releases every loser's hold in one statement, each with exactly one ledger row (a
 * loser who bid twice still has one hold and one row); the winner's stays. Reserve not met: all
 * released, one row each.
 */
const testBatchedHoldRelease = async () => {
  const { auctionId } = await createLiveAuction(2501);
  const losers = await Promise.all([25012, 25013, 25014].map(n => createUser('bidder', n, 5000)));
  const winner = await createUser('bidder', 25015, 5000);
  let amount = 10000;
  for (const b of [losers[0], losers[1], losers[2], losers[0], winner]) {
    amount += 500;
    await biddingService.placeBid(b.id, { auction_id: auctionId, amount });
  }
  await prisma.auction.update({ where: { id: auctionId }, data: { endTime: new Date(Date.now() - 1000) } });
  const result = await biddingService.endAuction(auctionId);
  assert(result.winnerId === winner.id, 'Wrong winner');
  for (const l of losers) {
    const holds = await prisma.bidHold.findMany({ where: { walletId: l.walletId } });
    assert(holds.length === 1 && holds[0].status === 'released', `Loser has ${holds.length} hold(s), status ${holds[0]?.status}`);
    assert((await walletTransactionCount(l.walletId, 'bid_release')) === 1, 'A released hold does not have exactly one ledger row');
    const row = await prisma.walletTransaction.findFirstOrThrow({ where: { walletId: l.walletId, transactionType: 'bid_release' } });
    assert(toNumber(row.amount) === BID_COMMITMENT_AMOUNT && toNumber(row.balanceBefore) === 5000 && toNumber(row.balanceAfter) === 5000, 'Release row has the wrong amounts');
  }
  const winnerHold = await prisma.bidHold.findFirstOrThrow({ where: { walletId: winner.walletId } });
  assert(winnerHold.status === 'held', "Winner's hold must stay until payment");
  assert((await walletTransactionCount(winner.walletId, 'bid_release')) === 0, 'Winner got a release row');

  // Reserve not met: every hold goes back, one row each.
  const { auctionId: reserved } = await createLiveAuction(2502);
  await prisma.auction.update({ where: { id: reserved }, data: { reservePrice: 99999 } });
  const a = await createUser('bidder', 25022, 5000);
  const b = await createUser('bidder', 25023, 5000);
  await biddingService.placeBid(a.id, { auction_id: reserved, amount: 10500 });
  await biddingService.placeBid(b.id, { auction_id: reserved, amount: 11000 });
  await prisma.auction.update({ where: { id: reserved }, data: { endTime: new Date(Date.now() - 1000) } });
  const r = await biddingService.endAuction(reserved);
  assert(!r.reserveMet, 'Reserve should not be met');
  for (const u of [a, b]) {
    assert((await walletTransactionCount(u.walletId, 'bid_release')) === 1, 'Reserve-not-met release is missing its ledger row');
  }
  assert((await prisma.bidHold.count({ where: { bid: { auctionId: reserved }, status: 'held' } })) === 0, 'Reserve not met left a hold');
};

/**
 * What one bid costs the database: placeBid's transaction is BEGIN … COMMIT with at most 12
 * statements (was 19). Counted on the transaction's own connection.
 */
const testPlaceBidQueryBudget = async () => {
  const { auctionId } = await createLiveAuction(2601);
  const bidder = await createUser('bidder', 26012, 5000);
  const seen: Array<{ client: unknown; text: string }> = [];
  const original = (Client.prototype as any).query;
  (Client.prototype as any).query = function (this: unknown, ...args: any[]) {
    const q = args[0];
    seen.push({ client: this, text: typeof q === 'string' ? q : String(q?.text ?? '') });
    return original.apply(this, args);
  };
  try {
    await biddingService.placeBid(bidder.id, { auction_id: auctionId, amount: 10500 });
  } finally {
    (Client.prototype as any).query = original;
  }
  const lock = seen.find(s => /FROM auctions a LEFT JOIN gadgets g/.test(s.text));
  assert(lock, 'Could not find the auction lock');
  const mine = seen.filter(s => s.client === lock!.client).map(s => s.text.trim());
  const begin = mine.lastIndexOf('BEGIN', mine.findIndex(t => /FROM auctions a LEFT JOIN gadgets g/.test(t)));
  const commit = mine.indexOf('COMMIT', begin);
  const statements = commit - begin + 1;
  assert(begin >= 0 && commit > begin, 'Could not find the bid transaction');
  assert(statements <= 12, `placeBid's transaction ran ${statements} statements (budget 12)`);
};

/**
 * Hub storage (owner's rule): an item waiting at the hub for its seller is free for 7 days, then a
 * ₦1,000 pending seller charge per Lagos day up to day 30, added by the job however often it runs
 * (one per order per day in the database), and taken off the seller's 6 pm payout like the rider
 * charges. The day-14 reminder goes once. Items our rider is taking back aren't charged.
 */
const testHubStorageCharges = () =>
  withPayoutsLive(false, async () => {
    const now = futureRun();
    const seller = await createPayableSeller(16501);
    const due = await createReadyOrder(seller, 16511, 50000);
    // A failed check the seller chose to collect, 10 Lagos days before `now`.
    const waiting = await createReadyOrder(seller, 16512, 30000);
    const riderBack = await createReadyOrder(seller, 16513, 30000);
    const chosen = new Date(now.getTime() - 10 * DAY_MS);
    for (const [o, choice] of [
      [waiting, 'collect'],
      [riderBack, 'deliver'],
    ] as const) {
      await prisma.order.update({
        where: { id: o.id },
        data: {
          paymentStatus: 'refunded',
          fulfillmentStatus: 'received_by_backoffice',
          payoutStatus: 'held',
          failedChoice: choice,
          failedChoiceAt: chosen,
        },
      });
    }
    const storageOf = (orderId: string) =>
      prisma.sellerCharge.findMany({ where: { orderId, storageDay: { not: null } }, orderBy: { storageDay: 'asc' } });

    // Day 10: days 8, 9 and 10, even with two runs at once (two servers, or a slow tick).
    await Promise.all([hubStorage.chargeHubStorage(now), hubStorage.chargeHubStorage(now)]);
    let charges = await storageOf(waiting.id);
    assert(charges.length === 3, `Expected 3 storage days by day 10, got ${charges.length}`);
    assert(charges.every(c => toNumber(c.amount) === 1000 && c.status === 'pending' && c.sellerId === seller.id), 'Storage charges are not pending ₦1,000 for the seller');
    assert(/^Hub storage, (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{1,2} [A-Z][a-z]{2}$/.test(charges[0].reason), `Bad charge reason ${charges[0].reason}`);
    assert((await storageOf(riderBack.id)).length === 0, 'An item our rider is taking back was charged storage');
    const again = await hubStorage.chargeHubStorage(now);
    assert(again.charged === 0 && (await storageOf(waiting.id)).length === 3, 'Running again the same day charged again');
    const reminder = () =>
      prisma.notification.count({ where: { userId: seller.id, data: { path: ['reminder'], equals: 'hub_storage_14' } } });
    assert((await reminder()) === 0, 'Storage reminder sent before day 14');

    // Day 15 (the job was down for days): the missed days are caught up, the day-14 reminder goes once.
    const later = new Date(now.getTime() + 5 * DAY_MS);
    await hubStorage.chargeHubStorage(later);
    await hubStorage.chargeHubStorage(later);
    charges = await storageOf(waiting.id);
    assert(charges.length === 8, `Expected 8 storage days by day 15, got ${charges.length}`);
    assert(new Set(charges.map(c => c.storageDay!.toISOString())).size === 8, 'A storage day was charged twice');
    assert((await reminder()) === 1, 'The day-14 storage reminder was not sent exactly once');

    // Taken off the 6 pm payout like any pending charge: ₦50,000 − ₦8,000.
    const run = await payoutsService.runDuePayouts(later, { sellerIds: [seller.id] });
    assert(run?.created.length === 1, 'The payout run made no batch');
    const [batch] = await batchesOf(seller.id);
    assert(toNumber(batch.amount) === 42000 && toNumber(batch.chargesTotal) === 8000, `Batch ${toNumber(batch.amount)} with charges ${toNumber(batch.chargesTotal)}, expected 42000 and 8000`);
    assert((await storageOf(waiting.id)).every(c => c.status === 'applied' && c.payoutId === batch.id), 'Storage charges were not taken off the payout');
    assert((await orderRow(due.id)).payoutBatchId === batch.id, 'The due order was not in the batch');

    // Day 40: charging stops at day 30 (23 days, ₦23,000), and it's never charged again.
    const muchLater = new Date(now.getTime() + 30 * DAY_MS);
    await hubStorage.chargeHubStorage(muchLater);
    charges = await storageOf(waiting.id);
    assert(charges.length === 23, `Expected storage to stop at 23 days, got ${charges.length}`);
    assert(charges.reduce((sum, c) => sum + toNumber(c.amount), 0) === 23000, 'Storage came to more than ₦23,000');

    // Collected: nothing more is added.
    await prisma.order.update({ where: { id: waiting.id }, data: { returnedToSellerAt: muchLater, fulfillmentStatus: 'cancelled' } });
    const after = await hubStorage.chargeHubStorage(new Date(muchLater.getTime() + DAY_MS));
    assert(after.charged === 0, 'A collected item was charged storage');
  });

/**
 * Delete my account (seller, and our team for an emailed request): refused while a sale is on its way
 * or money is still owed; then the account is wiped and the store goes with it (staff off the team and
 * their staff accounts deleted, the listing waiting for our check withdrawn, followers gone), orders kept.
 */
const testSellerAccountDeletion = async () => {
  const seller = await createPayableSeller(9101);
  const ready = await createReadyOrder(seller, 9102, 50000);
  const unconfirmed = await createReadyOrder(seller, 9103, 20000, 'pending');

  let blocker = await accountDeletionBlocker(seller.id, 0);
  assert(blocker?.key === 'order_in_progress', `Expected a sale on its way to block deletion, got ${blocker?.key}`);

  await prisma.order.update({ where: { id: unconfirmed.id }, data: { buyerConfirmedAt: new Date(), payoutStatus: 'paid' } });
  blocker = await accountDeletionBlocker(seller.id, 0);
  assert(blocker?.key === 'payout_owed', `Expected an unpaid payout to block deletion, got ${blocker?.key}`);

  await prisma.order.update({ where: { id: ready.id }, data: { payoutStatus: 'sending' } });
  blocker = await accountDeletionBlocker(seller.id, 0);
  assert(blocker?.key === 'payout_owed', 'A payout being sent did not block deletion');

  await prisma.order.update({ where: { id: ready.id }, data: { payoutStatus: 'paid' } });
  assert((await accountDeletionBlocker(seller.id, 0)) === null, 'A paid-out seller was still refused');
  blocker = await accountDeletionBlocker(seller.id, 1500);
  assert(blocker?.key === 'wallet_balance', 'Money in the wallet did not block deletion');

  // The store: a staff member signed in, a listing waiting for our check, a follower.
  const staffUser = await prisma.user.create({
    data: {
      phoneNumber: phone(9104),
      email: 'payment-e2e-9104@example.test',
      fullName: 'Payment E2E staff 9104',
      passwordHash: 'test-password-hash',
      role: 'staff',
      isVerified: true,
      isActive: true,
    },
  });
  await prisma.storeStaff.create({
    data: { sellerId: seller.id, fullName: 'Payment E2E staff 9104', phone: phone(9104), email: 'payment-e2e-9104@example.test', userId: staffUser.id },
  });
  await prisma.storeStaff.create({ data: { sellerId: seller.id, fullName: 'Invited, not joined', phone: phone(9105) } });
  await prisma.refreshToken.create({
    data: { userId: staffUser.id, token: unique('staff-refresh'), expiresAt: new Date(Date.now() + DAY_MS) },
  });
  const category = await prisma.gadgetCategory.create({
    data: { name: 'Deletion E2E Category', slug: unique('deletion-e2e-category'), isActive: true },
  });
  const pending = await prisma.gadget.create({
    data: {
      sellerId: seller.id,
      categoryId: category.id,
      title: 'Deletion E2E pending listing',
      description: 'Waiting for our check',
      condition: 'excellent',
      images: ['https://example.test/gadget.jpg'],
      status: 'pending',
    },
  });
  await prisma.follow.create({ data: { followerId: ready.buyerId, sellerId: seller.id } });

  const erased = await eraseAccount(seller.id);
  assert(
    erased.staff_removed === 2 && erased.staff_accounts_deleted === 1 && erased.listings_withdrawn === 1,
    `Unexpected erase result ${JSON.stringify(erased)}`
  );

  const gone = await prisma.user.findUniqueOrThrow({ where: { id: seller.id } });
  assert(gone.fullName === 'Deleted user' && gone.email === null && gone.deletedAt && gone.isActive === false, 'Seller was not wiped');
  assert(gone.payoutAccountNumber === null && gone.payoutBankCode === null, 'Payout account survived deletion');
  assert((await prisma.storeStaff.count({ where: { sellerId: seller.id } })) === 0, 'Store staff are still on the team');
  assert(
    (await prisma.refreshToken.count({ where: { userId: staffUser.id, isRevoked: false } })) === 0,
    'Store staff are still signed in'
  );
  const staffGone = await prisma.user.findUniqueOrThrow({ where: { id: staffUser.id } });
  assert(
    staffGone.deletedAt && staffGone.email === null && staffGone.fullName === 'Deleted user' && staffGone.phoneNumber !== gone.phoneNumber,
    'The staff account was not deleted with the store'
  );
  const withdrawn = await prisma.gadget.findUniqueOrThrow({ where: { id: pending.id } });
  assert(withdrawn.status === 'rejected', `Pending listing is ${withdrawn.status}, expected rejected`);
  assert((await prisma.follow.count({ where: { sellerId: seller.id } })) === 0, 'Followers still follow a deleted store');
  assert((await prisma.order.count({ where: { sellerId: seller.id } })) === 2, 'Orders were not kept');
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
  ['Buy-now closes once bids reach its price, and after the end time', testBuyNowClosesAtItsPrice],
  ['Auction end releases losers’ holds atomically', testEndAuctionReleasesHolds],
  ['Order changes notify admins on commit only', testOrderUpdateNotifies],
  ['₦5,000 fee blocks bidding until paid once from the wallet', testMissedPaymentFee],
  ['3 missed payments in 90 days pause bidding for 30 days', testThirdMissPausesBidding],
  ['Two charges for one order: paid once, extra refunded', testDoublePaymentIsRefunded],
  ['Late payment after reassignment is refunded', testLatePaymentAfterReassignIsRefunded],
  ['Parallel bids cannot hold more than the wallet has', testParallelBidsCannotOverHold],
  ['Overlapping expiry runs act once', testOverlappingExpiryRunsOnce],
  ['Idempotency key: wallet funding starts one checkout', testIdempotentWalletFunding],
  ['Idempotency key: wallet order payment debits once', testIdempotentWalletOrderPayment],
  ['Idempotency key: saved-card payment charges once', testIdempotentCardPayment],
  ['Idempotency key: withdrawal pays out once', testIdempotentWithdraw],
  ['Idempotency key: bid is placed once', testIdempotentBid],
  ['Idempotency key: bad key, other endpoint, stuck claim, expiry', testIdempotencyKeyRules],
  ['6 pm payout run: one batch per seller, charges off, blocked sellers wait', testPayoutRunBatchesDueOrders],
  ['6 pm payout run: same window, overlapping and two servers pay once', testPayoutRunPaysOnce],
  ['6 pm payout run: marked paid once by hand; failed goes to the next 6 pm', testPayoutSettledByHand],
  ['6 pm payout run (live, Paystack faked): one transfer in kobo, webhook settles once', testPayoutRunLiveTransfers],
  ['6 pm payout run (live): refused and stuck transfers never pay twice', testPayoutRunLiveFailures],
  ['Chargebacks: held while open, then settled by what we can prove; failed refunds recorded once', testChargebackAndRefundEvents],
  ['Admin refund of a card payment goes back to the card, once', testAdminRefundGoesBackToCard],
  ['Admin cancel with bids: second admin approves, holds released, strike applied', testAdminCancelWithBids],
  ['Cases: 48-hour window after delivery; refund after payout becomes one seller charge', testCaseWindowAndClawback],
  ['Admin pause, resume, add 1 hour and end now: locked, second admin with bids', testAdminAuctionActions],
  ['Auto-bids answer one step above, up to the maximum', testAutoBids],
  ['Failed hub check paid by card: refunded to the card once', testHubRefundToCard],
  ['Payout reversed after success: orders go back, next run pays once', testPayoutReversedAfterSuccess],
  ['Saved-card payment charges whole kobo', testSavedCardChargesWholeKobo],
  ['Buy-now: ₦1,000 commitment, missed payment rules, back to the seller', testBuyNowCommitmentMissAndRelist],
  ['Unpaid with no next bidder (or all passed): back to the seller to relist', testNoNextBidderGoesBackToSeller],
  ["Bid or buy-now from the seller's phone or card is refused; shared phones flagged", testSameDeviceAsSellerRefused],
  ['Anti-snipe extends from the bid time and tells watchers', testAntiSnipeFromBidTime],
  ['Auction end releases holds in one batch, one ledger row each', testBatchedHoldRelease],
  ["placeBid's transaction stays within 12 statements", testPlaceBidQueryBudget],
  ['Hub storage: ₦1,000 a day after 7 free days, once per day, off the 6 pm payout', testHubStorageCharges],
  ['Delete my account (seller): waits for sales and payouts, then the store goes with it', testSellerAccountDeletion],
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
