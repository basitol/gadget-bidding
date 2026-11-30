import { Router } from 'express';
import * as walletController from '../controllers/wallet.controller';
import * as walletValidator from '../validators/wallet.validator';
import { handleValidationErrors } from '../middlewares/validation.middleware';
import { authenticate } from '../middlewares/auth.middleware';
import { idempotent } from '../middlewares/idempotency.middleware';
import {
  accountResolveRateLimiter,
  paymentVerificationRateLimiter,
  walletFundingRateLimiter,
  walletWithdrawalRateLimiter,
} from '../middlewares/security.middleware';

const router: Router = Router();

/**
 * @route   GET /api/v1/wallet
 * @desc    Get wallet balance (alias)
 * @access  Private
 */
router.get('/', authenticate, walletController.getBalance);

/**
 * @route   GET /api/v1/wallet/balance
 * @desc    Get wallet balance
 * @access  Private
 */
router.get('/balance', authenticate, walletController.getBalance);

/**
 * @route   GET /api/v1/wallet/transactions
 * @desc    Get wallet transactions
 * @access  Private
 */
router.get(
  '/transactions',
  authenticate,
  walletValidator.validateTransactionFilters,
  handleValidationErrors,
  walletController.getTransactions
);

/**
 * @route   POST /api/v1/wallet/fund
 * @desc    Initialize wallet funding
 * @access  Private
 */
router.post(
  '/fund',
  walletFundingRateLimiter,
  authenticate,
  walletValidator.validateFundWallet,
  handleValidationErrors,
  idempotent('wallet.fund'), // Idempotency-Key: a retry returns the same checkout
  walletController.fundWallet
);

/**
 * @route   GET /api/v1/wallet/verify-payment
 * @desc    Verify payment
 * @access  Private
 */
router.get(
  '/verify-payment',
  paymentVerificationRateLimiter,
  authenticate,
  walletValidator.validateVerifyPayment,
  handleValidationErrors,
  walletController.verifyPayment
);

/**
 * @route   POST /api/v1/wallet/withdraw
 * @desc    Withdraw funds
 * @access  Private
 */
router.post(
  '/withdraw',
  walletWithdrawalRateLimiter,
  authenticate,
  walletValidator.validateWithdraw,
  handleValidationErrors,
  idempotent('wallet.withdraw'), // Idempotency-Key: a retry after a timeout never pays out twice
  walletController.withdraw
);

/**
 * @route   GET /api/v1/wallet/banks
 * @desc    List Nigerian banks
 * @access  Public
 */
router.get('/banks', walletController.listBanks);

/**
 * @route   GET /api/v1/wallet/resolve-account
 * @desc    Resolve account number
 * @access  Private
 */
router.get(
  '/resolve-account',
  authenticate,
  accountResolveRateLimiter,
  walletValidator.validateResolveAccount,
  handleValidationErrors,
  walletController.resolveAccount
);

/**
 * @route   GET /api/v1/wallet/callback
 * @desc    Payment callback redirect to app
 * @access  Public
 */
router.get('/callback', walletController.handlePaymentCallback);
router.get('/verify', walletController.handlePaymentCallback);

export default router;
