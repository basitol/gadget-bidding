import prisma from '../../config/prisma';
import { Request, Response } from 'express';
import config from '../../config';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response';
import * as walletService from '../../services/wallet/wallet.service';
import * as paystackService from '../../services/payment/paystack.service';
import * as monnifyService from '../../services/payment/monnify.service';
import * as savedCardService from '../../services/buyer/savedCard.service';
import * as riskService from '../../services/risk/risk.service';
import * as auditService from '../../services/audit/audit.service';
import * as payoutAccountService from '../../services/seller/payoutAccount.service';
import * as withdrawalAccountService from '../../services/buyer/withdrawalAccount.service';
import { query } from '../../config/database';
import logger from '../../utils/logger';
import { safeErrorMessage, USER_ERRORS } from '../../utils/errors';

type PaymentGatewayName = 'paystack' | 'monnify';

const getGatewayService = (gateway: unknown) =>
  gateway === 'monnify' ? monnifyService : paystackService;

const resolveGatewayName = (gateway: unknown): PaymentGatewayName =>
  gateway === 'monnify' ? 'monnify' : 'paystack';

/**
 * Get wallet balance
 * GET /api/v1/wallet/balance
 */
export const getBalance = async (req: Request, res: Response) => {
  try {
    if (!req.user) {
      return sendError(res, 'User not authenticated', 401);
    }

    const balance = await walletService.getWalletBalance(req.user.user_id);
    const availableBalance = await walletService.getAvailableBalance(
      req.user.user_id
    );
    const wallet = await walletService.getUserWallet(req.user.user_id);

    sendSuccess(res, {
      balance,
      available_balance: availableBalance,
      currency: wallet?.currency || 'NGN',
      is_locked: wallet?.is_locked || false,
    });
  } catch (error: unknown) {
    logger.error('Get balance error:', error);
    sendError(res, safeErrorMessage(error, 'Failed to get balance'), 500);
  }
};

/**
 * Get wallet transactions
 * GET /api/v1/wallet/transactions
 */
export const getTransactions = async (req: Request, res: Response) => {
  try {
    if (!req.user) {
      return sendError(res, 'User not authenticated', 401);
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;

    const { transactions, total } = await walletService.getWalletTransactions(
      req.user.user_id,
      page,
      limit
    );

    sendPaginated(res, transactions, page, limit, total);
  } catch (error: unknown) {
    logger.error('Get transactions error:', error);
    sendError(res, safeErrorMessage(error, 'Failed to get transactions'), 500);
  }
};

/**
 * Initialize wallet funding
 * POST /api/v1/wallet/fund
 */
export const fundWallet = async (req: Request, res: Response) => {
  try {
    if (!req.user) {
      return sendError(res, 'User not authenticated', 401);
    }

    const { amount, email } = req.body;
    const gateway = resolveGatewayName(req.body.gateway);

    const paymentData = await getGatewayService(gateway).initializePayment(
      email,
      amount,
      req.user.user_id,
      {
        purpose: 'wallet_funding',
      }
    );

    await query(
      `INSERT INTO payment_transactions
       (user_id, payment_gateway, gateway_reference, amount, currency, status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        req.user.user_id,
        gateway,
        paymentData.reference,
        amount,
        'NGN',
        'pending',
        JSON.stringify({ purpose: 'wallet_funding' }),
      ]
    );

    sendSuccess(
      res,
      {
        authorization_url: paymentData.authorization_url,
        reference: paymentData.reference,
      },
      'Payment initialized successfully'
    );
  } catch (error: unknown) {
    logger.error('Fund wallet error:', error);
    sendError(
      res,
      safeErrorMessage(error, 'Failed to initialize payment'),
      500
    );
  }
};

/**
 * Verify payment
 * GET /api/v1/wallet/verify-payment
 */
export const verifyPayment = async (req: Request, res: Response) => {
  try {
    if (!req.user) {
      return sendError(res, 'User not authenticated', 401);
    }

    const { reference } = req.query as { reference: string };
    if (!reference?.trim()) {
      return sendError(res, 'Payment reference is required', 400);
    }

    const gatewayRow = await query<{ payment_gateway: string }>(
      'SELECT payment_gateway FROM payment_transactions WHERE gateway_reference = $1',
      [reference]
    );
    const gateway = resolveGatewayName(gatewayRow[0]?.payment_gateway);

    const verification = await getGatewayService(gateway).verifyPayment(
      reference
    );

    if (!verification.status) {
      auditService.recordPaymentVerificationFailed(
        req,
        reference,
        USER_ERRORS.PAYMENT_FAILED
      );
      riskService
        .recordPaymentFailure(
          req.user.user_id,
          reference,
          USER_ERRORS.PAYMENT_FAILED
        )
        .catch(err => {
          logger.error('Failed to record payment risk:', err);
        });
      return sendError(res, USER_ERRORS.PAYMENT_FAILED, 400);
    }

    const result = await walletService.processWalletFunding({
      userId: req.user.user_id,
      reference,
      amount: verification.amount,
      gatewayResponse: verification.gatewayResponse,
      source: 'verify',
      gateway,
    });
    if (gateway === 'paystack') {
      await savedCardService.saveFromGateway(req.user.user_id, verification.gatewayResponse);
    }

    sendSuccess(res, {
      message: result.alreadyProcessed
        ? USER_ERRORS.PAYMENT_ALREADY_PROCESSED
        : 'Payment successful',
      amount: result.amount,
      currency: result.currency,
    });
  } catch (error: unknown) {
    logger.error('Verify payment error:', error);
    const message =
      error instanceof Error ? error.message : USER_ERRORS.PAYMENT_FAILED;
    auditService.recordPaymentVerificationFailed(
      req,
      req.query.reference as string,
      message
    );
    riskService
      .recordPaymentFailure(
        req.user?.user_id,
        req.query.reference as string,
        message
      )
      .catch(err => {
        logger.error('Failed to record payment risk:', err);
      });
    if (message === 'Payment reference not found') {
      return sendError(res, USER_ERRORS.PAYMENT_NOT_FOUND, 404);
    }
    if (message === 'Payment reference does not belong to this account') {
      return sendError(res, USER_ERRORS.PAYMENT_NOT_YOURS, 403);
    }
    if (message === 'Payment amount mismatch') {
      return sendError(res, USER_ERRORS.PAYMENT_AMOUNT_MISMATCH, 400);
    }
    sendError(res, safeErrorMessage(error, USER_ERRORS.PAYMENT_FAILED), 500);
  }
};

const refuse = (res: Response, status: number, error: string, code: string, extra?: Record<string, unknown>) =>
  res.status(status).json({ success: false, error, code, ...extra });

/**
 * Withdraw funds.
 * POST /api/v1/wallet/withdraw { amount }
 *
 * Sellers: always paid to their saved payout account (bank details in the body are ignored),
 * and only once they have one and 2-step sign-in is on. Buyers: the same, to their withdrawal
 * account in their own name (withdrawBuyer). Everyone else: disabled.
 */
export const withdraw = async (req: Request, res: Response) => {
  if (req.user?.role === 'bidder') return withdrawBuyer(req, res);
  if (req.user?.role !== 'seller') {
    return sendError(res, USER_ERRORS.WITHDRAWALS_DISABLED, 503);
  }
  const userId = req.user.user_id;

  try {
    const { account, twoStepEnabled } = await payoutAccountService.getPayoutReadiness(userId);
    const missing = [!account && 'payout_account', !twoStepEnabled && 'two_step'].filter(Boolean);
    if (!account) {
      return refuse(res, 403, 'Add your payout account first.', 'PAYOUT_ACCOUNT_REQUIRED', { missing });
    }
    if (!twoStepEnabled) {
      return refuse(res, 403, 'Turn on 2-step sign-in before your first payout.', 'TWO_STEP_REQUIRED', { missing });
    }
    // A recently changed payout account: nothing goes out until the safety pause ends.
    const paused = await prisma.user.findUnique({ where: { id: userId }, select: { payoutsPausedUntil: true } });
    if (paused?.payoutsPausedUntil && paused.payoutsPausedUntil > new Date()) {
      const day = paused.payoutsPausedUntil.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
      return refuse(res, 403, `Payouts resume on ${day} — your payout account changed recently.`, 'PAYOUTS_PAUSED', {
        resumes_at: paused.payoutsPausedUntil.toISOString(),
      });
    }

    const amount = Number(req.body.amount);
    if (!Number.isInteger(amount)) {
      return refuse(res, 400, 'Enter a whole naira amount, like 25000.', 'INVALID_AMOUNT');
    }
    if (!walletService.sellerPayoutsOpen()) {
      return sendError(res, USER_ERRORS.WITHDRAWALS_DISABLED, 503);
    }

    const payout = await walletService.withdrawToPayoutAccount(userId, amount, account);
    const to = payoutAccountService.maskAccount(account);
    auditService.recordAuditEventSafe({
      req,
      action: 'seller_payout_requested',
      resourceType: 'wallet_transaction',
      resourceId: payout.id,
      changes: { amount, reference: payout.reference, bank_name: to.bank_name, account_last4: to.account_number_last4 },
    });

    sendSuccess(
      res,
      {
        transaction_id: payout.id,
        reference: payout.reference,
        amount,
        status: payout.status,
        payout_account: to,
      },
      `On its way to ${to.bank_name} ••••${to.account_number_last4}.`
    );
  } catch (error: unknown) {
    if (error instanceof walletService.PayoutSendError) {
      return refuse(res, 502, error.message, 'PAYOUT_NOT_SENT');
    }
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('Insufficient available balance')) {
      const available = Math.max(0, Math.floor(await walletService.getAvailableBalance(userId).catch(() => 0)));
      return refuse(
        res,
        400,
        `That's more than you can withdraw. You can withdraw up to ₦${available.toLocaleString('en-NG')}.`,
        'INSUFFICIENT_BALANCE'
      );
    }
    if (message.startsWith('Wallet is locked')) {
      return refuse(res, 403, 'Your wallet is locked. Contact support.', 'WALLET_LOCKED');
    }
    logger.error('Seller withdraw error:', error);
    sendError(res, "We couldn't start your payout. Try again.", 500);
  }
};

/**
 * A buyer's withdrawal (owner's rule, 2026-12-02): to their withdrawal account in their own name
 * (/me/withdrawal-account), 2-step sign-in on, at least ₦1,000, not while a recent account change
 * pauses it. Sent like a seller's (Paystack transfer, same live switch).
 */
const withdrawBuyer = async (req: Request, res: Response) => {
  const userId = req.user!.user_id;
  try {
    const { account, twoStepEnabled, pausedUntil } = await withdrawalAccountService.getWithdrawalReadiness(userId);
    const missing = [!account && 'withdrawal_account', !twoStepEnabled && 'two_step'].filter(Boolean);
    if (!account) {
      return refuse(res, 403, 'Add your bank account first.', 'WITHDRAWAL_ACCOUNT_REQUIRED', { missing });
    }
    if (!twoStepEnabled) {
      return refuse(res, 403, 'Turn on 2-step sign-in before you withdraw.', 'TWO_STEP_REQUIRED', { missing });
    }
    if (pausedUntil) {
      const day = pausedUntil.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
      return refuse(res, 403, `Withdrawals resume on ${day}: your bank account changed recently.`, 'WITHDRAWALS_PAUSED', {
        resumes_at: pausedUntil.toISOString(),
      });
    }
    const amount = Number(req.body.amount);
    if (!Number.isInteger(amount)) {
      return refuse(res, 400, 'Enter a whole naira amount, like 25000.', 'INVALID_AMOUNT');
    }
    if (amount < withdrawalAccountService.MIN_WITHDRAWAL) {
      return refuse(res, 400, `The least you can withdraw is ₦${withdrawalAccountService.MIN_WITHDRAWAL.toLocaleString('en-NG')}.`, 'BELOW_MINIMUM');
    }
    if (!walletService.sellerPayoutsOpen()) {
      return sendError(res, USER_ERRORS.WITHDRAWALS_DISABLED, 503);
    }

    const sent = await walletService.withdrawToPayoutAccount(userId, amount, account);
    const to = payoutAccountService.maskAccount(account);
    auditService.recordAuditEventSafe({
      req,
      action: 'buyer_withdrawal_requested',
      resourceType: 'wallet_transaction',
      resourceId: sent.id,
      changes: { amount, reference: sent.reference, bank_name: to.bank_name, account_last4: to.account_number_last4 },
    });
    sendSuccess(
      res,
      { transaction_id: sent.id, reference: sent.reference, amount, status: sent.status, payout_account: to },
      `On its way to ${to.bank_name} ••••${to.account_number_last4}.`
    );
  } catch (error: unknown) {
    if (error instanceof walletService.PayoutSendError) {
      return refuse(res, 502, error.message.replace('payout', 'withdrawal'), 'PAYOUT_NOT_SENT');
    }
    if (error instanceof withdrawalAccountService.WithdrawalAccountError) {
      return refuse(res, error.status, error.message, error.code ?? 'WITHDRAWAL_REFUSED');
    }
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('Insufficient available balance')) {
      const available = Math.max(0, Math.floor(await walletService.getAvailableBalance(userId).catch(() => 0)));
      return refuse(
        res,
        400,
        `That's more than you can withdraw. You can withdraw up to ₦${available.toLocaleString('en-NG')}.`,
        'INSUFFICIENT_BALANCE'
      );
    }
    if (message.startsWith('Wallet is locked')) {
      return refuse(res, 403, 'Your wallet is locked. Contact support.', 'WALLET_LOCKED');
    }
    logger.error('Buyer withdraw error:', error);
    sendError(res, "We couldn't start your withdrawal. Try again.", 500);
  }
};

/**
 * List Nigerian banks
 * GET /api/v1/wallet/banks
 */
export const listBanks = async (_req: Request, res: Response) => {
  try {
    // Paystack's bank list (plus its test bank when on test keys).
    const banks = await payoutAccountService.listPayoutBanks();
    sendSuccess(res, banks);
  } catch (error: unknown) {
    logger.error('List banks error:', error);
    sendError(res, safeErrorMessage(error, 'Failed to get banks'), 500);
  }
};

/**
 * Resolve account number
 * GET /api/v1/wallet/resolve-account
 */
export const resolveAccount = async (req: Request, res: Response) => {
  try {
    const { account_number, bank_code } = req.query as {
      account_number: string;
      bank_code: string;
    };

    const accountDetails = await paystackService.resolveAccountNumber(
      account_number,
      bank_code
    );

    sendSuccess(res, accountDetails);
  } catch (error: unknown) {
    logger.error('Resolve account error:', error);
    sendError(res, safeErrorMessage(error, 'Failed to resolve account'), 400);
  }
};

/**
 * Handle payment redirect callback from Paystack
 * GET /wallet/verify or GET /api/v1/wallet/callback
 *
 * Credits the wallet server-side (idempotent) before redirecting the browser
 * back into the app, so the balance is updated even if the app never retries.
 */
export const handlePaymentCallback = async (req: Request, res: Response) => {
  // Paystack's redirect can repeat `reference` (?reference=x&reference=x), which Express reads as an array.
  const rawRef = req.query.reference || req.query.trxref || '';
  const reference = String(Array.isArray(rawRef) ? rawRef[0] : rawRef).trim();
  const deepLinkUrl = `${config.mobileAppUrl}wallet/verify?reference=${encodeURIComponent(reference)}`;

  let paymentStatus: 'success' | 'pending' = 'success';
  let paymentMessage =
    'Your payment process is complete. Tap below to return to Gadgets Bidding.';

  if (reference) {
    try {
      const txResult = await query<{ user_id: string; payment_gateway: string; metadata: any }>(
        'SELECT user_id, payment_gateway, metadata FROM payment_transactions WHERE gateway_reference = $1',
        [reference]
      );
      const userId = txResult[0]?.user_id;
      const gateway = resolveGatewayName(txResult[0]?.payment_gateway);
      // Only wallet top-ups are finished here. Order payments and "Add a card" checks are
      // confirmed by the app (and the webhook), so this page just sends people back.
      const purpose = txResult[0]?.metadata?.purpose;
      const isTopUp = !purpose || purpose === 'wallet_funding';
      if (userId && !isTopUp) {
        paymentMessage = 'Go back to Gadgets Bidding to finish. The app confirms your payment.';
      }

      if (userId && isTopUp) {
        const verification = await getGatewayService(gateway).verifyPayment(
          reference
        );
        if (verification.status) {
          await walletService.processWalletFunding({
            userId,
            reference,
            amount: verification.amount,
            gatewayResponse: verification.gatewayResponse,
            source: 'verify',
            gateway,
          });
          if (gateway === 'paystack') {
            await savedCardService.saveFromGateway(userId, verification.gatewayResponse);
          }
        } else {
          paymentStatus = 'pending';
          paymentMessage =
            'Your payment was not completed. You have not been charged.';
        }
      }
    } catch (error) {
      logger.error('Payment callback verification error:', error);
      paymentStatus = 'pending';
      paymentMessage =
        'We could not confirm your payment right now. Your wallet will update automatically once the payment is confirmed.';
    }
  }

  const headingColor = paymentStatus === 'success' ? '#10B981' : '#F59E0B';
  const heading =
    paymentStatus === 'success' ? 'Payment Complete' : 'Payment Pending';

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Payment Complete - Gadgets Bidding</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #0F0F0F; color: #FFFFFF; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; text-align: center; }
    .card { background: #1A1A1A; border: 1px solid #2E2E2E; border-radius: 16px; padding: 36px 24px; max-width: 380px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
    .icon { font-size: 52px; margin-bottom: 16px; }
    h1 { font-size: 22px; margin-bottom: 8px; color: ${headingColor}; font-weight: 700; }
    p { font-size: 14px; color: #9CA3AF; margin-bottom: 24px; line-height: 1.5; }
    .btn { display: inline-block; background: #10B981; color: #FFFFFF; text-decoration: none; font-weight: 600; padding: 14px 28px; border-radius: 10px; font-size: 16px; width: 100%; box-sizing: border-box; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${paymentStatus === 'success' ? '✅' : '⏳'}</div>
    <h1>${heading}</h1>
    <p>${paymentMessage}</p>
    <p>If the app does not open automatically, tap the button below.</p>
    <a href="${deepLinkUrl}" class="btn">Open Gadgets Bidding App</a>
  </div>
  <script>
    function openApp() {
      window.location.href = "${deepLinkUrl}";
    }
    if (window.navigator && /Android|iPhone|iPad|iPod/i.test(window.navigator.userAgent)) {
      setTimeout(openApp, 300);
    }
    window.addEventListener('load', openApp);
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html');
  res.status(200).send(html);
};
