import { Request, Response, Router } from 'express';
import * as authController from '../controllers/auth.controller';
import * as authValidator from '../validators/auth.validator';
import { handleValidationErrors } from '../middlewares/validation.middleware';
import { authenticate } from '../middlewares/auth.middleware';
import {
  authRateLimiter,
  authSessionRateLimiter,
  codeSendRateLimiter,
  otpRateLimiter,
} from '../middlewares/security.middleware';

import { getSignInPanel } from '../../services/admin/overview.service';
import { clientOf } from '../../services/auth/sessions';
import { sendError, sendSuccess } from '../../utils/response';

const router: Router = Router();

/**
 * @route   GET /api/v1/auth/sign-in-panel
 * @desc    Live activity and escrow figure for the admin sign-in page (public-safe, cached 1 min)
 * @access  Public
 */
router.get('/sign-in-panel', async (_req, res) => {
  try {
    res.json({ success: true, data: await getSignInPanel() });
  } catch {
    res.status(500).json({ success: false, error: "Couldn't load right now" });
  }
});

/**
 * @route   POST /api/v1/auth/register
 * @desc    Register a new user
 * @access  Public
 */
router.post(
  '/register',
  authRateLimiter,
  authValidator.validateRegistration,
  handleValidationErrors,
  authController.register
);

/**
 * @route   POST /api/v1/auth/verify-otp
 * @desc    Verify OTP code
 * @access  Public
 */
router.post(
  '/verify-otp',
  otpRateLimiter,
  authValidator.validateOTPVerification,
  handleValidationErrors,
  authController.verifyOTP
);

/**
 * @route   POST /api/v1/auth/login
 * @desc    Login user
 * @access  Public
 */
router.post(
  '/login',
  authRateLimiter,
  authValidator.validateLogin,
  handleValidationErrors,
  authController.login
);

/**
 * @route   POST /api/v1/auth/social
 * @desc    Login with Google/Apple identity token
 * @access  Public
 */
router.post(
  '/social',
  authRateLimiter,
  authValidator.validateSocialLogin,
  handleValidationErrors,
  authController.socialLogin
);

/**
 * @route   POST /api/v1/auth/refresh-token
 * @desc    Refresh access token
 * @access  Public
 */
router.post(
  '/refresh-token',
  authSessionRateLimiter,
  authValidator.validateRefreshToken,
  handleValidationErrors,
  authController.refreshToken
);

/**
 * @route   POST /api/v1/auth/logout
 * @desc    Logout user
 * @access  Public
 */
router.post(
  '/logout',
  authSessionRateLimiter,
  authValidator.validateRefreshToken,
  handleValidationErrors,
  authController.logout
);

/**
 * @route   POST /api/v1/auth/resend-otp
 * @desc    Resend OTP code
 * @access  Public
 */
router.post(
  '/resend-otp',
  codeSendRateLimiter,
  authValidator.validateResendOTP,
  handleValidationErrors,
  authController.resendOTP
);

/**
 * Email-first buyer sign-up:
 *   POST /signup/email → POST /signup/verify → POST /signup/complete
 * @access Public
 */
router.post(
  '/signup/email',
  codeSendRateLimiter,
  authValidator.validateSignupStart,
  handleValidationErrors,
  authController.signupStart
);
router.post(
  '/signup/verify',
  otpRateLimiter,
  authValidator.validateSignupVerify,
  handleValidationErrors,
  authController.signupVerify
);
router.post(
  '/signup/resend',
  codeSendRateLimiter,
  authValidator.validateSignupResend,
  handleValidationErrors,
  authController.signupResend
);
router.post(
  '/signup/complete',
  authRateLimiter,
  authValidator.validateSignupComplete,
  handleValidationErrors,
  authController.signupComplete
);
router.get('/username-available', authRateLimiter, authController.usernameAvailable);

/**
 * Password reset:
 *   POST /password/forgot → POST /password/verify → POST /password/reset
 * @access Public
 */
router.post(
  '/password/forgot',
  codeSendRateLimiter,
  authValidator.validatePasswordForgot,
  handleValidationErrors,
  authController.passwordForgot
);
router.post(
  '/password/verify',
  otpRateLimiter,
  authValidator.validatePasswordVerify,
  handleValidationErrors,
  authController.passwordVerify
);
router.post(
  '/password/resend',
  codeSendRateLimiter,
  authValidator.validatePasswordResend,
  handleValidationErrors,
  authController.passwordResend
);
router.post(
  '/password/reset',
  authRateLimiter,
  authValidator.validatePasswordReset,
  handleValidationErrors,
  authController.passwordReset
);

/**
 * 2-step sign-in
 *   POST /login/2fa      — finish a sign-in with the code (email, text or authenticator app)
 *   GET  /2fa            — { enabled, method, email_hint, sms_phone_hint }
 *   POST /2fa/setup      — { method: totp | sms } → { secret, otpauth_uri } | { verification_id, phone_hint }
 *   POST /2fa/confirm    — { method, code, verification_id? } → the updated user
 *   PUT  /2fa            — { enabled, reauth_token }: the emailed code on/off (off clears every method)
 *   POST /2fa/backup-codes — { reauth_token } → { codes }: a new set (authenticator 2-step only)
 * Setting up, turning on/off and new backup codes need a reauth_token from POST /auth/reauth (below).
 */
router.post(
  '/login/2fa',
  otpRateLimiter,
  authValidator.validateLoginTwoFactor,
  handleValidationErrors,
  authController.loginTwoFactor
);
router.get('/2fa', authenticate, authController.getTwoFactor);
router.post(
  '/2fa/setup',
  codeSendRateLimiter,
  authenticate,
  authValidator.validateTwoFactorSetup,
  handleValidationErrors,
  authController.setupTwoFactor
);
router.post(
  '/2fa/confirm',
  otpRateLimiter,
  authenticate,
  authValidator.validateTwoFactorConfirm,
  handleValidationErrors,
  authController.confirmTwoFactor
);
router.put('/2fa', authRateLimiter, authenticate, authController.setTwoFactor);
router.post('/2fa/backup-codes', authRateLimiter, authenticate, authController.newBackupCodes);

/**
 * "Confirm it's you" before a sensitive change (email/phone change, 2-step changes, backup codes,
 * deleting the account): the password, then the 2-step code when it's on → a short-lived reauth_token.
 *   GET  /reauth  — { two_factor_method, email_code, email_hint }
 *   POST /reauth  — { password } | { email_code: true } | { reauth_id, code }
 */
router.get('/reauth', authenticate, authController.reauthOptions);
router.post('/reauth', authRateLimiter, authenticate, authController.reauth);

/**
 * @route   GET /api/v1/auth/me
 * @desc    Get current user profile
 * @access  Private
 */
router.get('/me', authenticate, authController.getCurrentUser);

/** The admin dashboard's CSRF token for its cookie session (it sends it as X-CSRF-Token on changes). */
router.get('/csrf', authenticate, authController.csrf);

/**
 * Team invites (Settings › Invite). The link in the email opens the dashboard's /invite/<token> page.
 *   GET  /team-invite/:token         — who invited them, as what (404 / 410 with a code when it can't be used)
 *   POST /team-invite/:token/accept  — { full_name, phone_number, password } → signed in
 */
const teamInvite =
  (fn: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    const team = await import('../../services/admin/team.service');
    try {
      sendSuccess(res, await fn(req));
    } catch (error: any) {
      if (error instanceof team.TeamError) {
        return res.status(error.status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      sendError(res, 'That didn’t work. Try again.', 500);
    }
  };
router.get(
  '/team-invite/:token',
  authRateLimiter,
  teamInvite(async req => (await import('../../services/admin/team.service')).readInvite(String(req.params.token)))
);
router.post('/team-invite/:token/accept', authRateLimiter, async (req: Request, res: Response) => {
  const team = await import('../../services/admin/team.service');
  try {
    // Signed in: the dashboard gets its session as cookies (sendSession), like a sign-in.
    const result = await team.acceptInvite(String(req.params.token), req.body ?? {}, clientOf(req), req);
    await authController.sendSession(req, res, result);
  } catch (error: any) {
    if (error instanceof team.TeamError) {
      return res.status(error.status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    sendError(res, 'That didn’t work. Try again.', 500);
  }
});

export default router;
