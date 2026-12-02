import { Request, Response } from 'express';
import { clientOf } from '../../services/auth/sessions';
import { sendSuccess, sendError } from '../../utils/response';
import * as authService from '../../services/auth/auth.service';
import * as twoFactorService from '../../services/auth/twoFactor.service';
import * as reauthService from '../../services/auth/reauth.service';
import { SocialSignInUnavailableError } from '../../services/auth/socialAuth.service';
import * as riskService from '../../services/risk/risk.service';
import * as auditService from '../../services/audit/audit.service';
import logger from '../../utils/logger';
import { verifyAccessToken } from '../../utils/jwt';
import {
  CSRF_FAILED,
  CSRF_HEADER,
  REFRESH_COOKIE,
  clearSessionCookies,
  csrfMatches,
  csrfTokenFor,
  readCookie,
  setAccessCookie,
  setSessionCookies,
  wantsCookies,
} from '../middlewares/authCookies';

/**
 * Register new user
 * POST /api/v1/auth/register
 */
export const register = async (req: Request, res: Response) => {
  try {
    const { phone_number, email, full_name, password, account_type, accepted_terms } =
      req.body;

    const result = await authService.registerUser({
      phone_number,
      email,
      full_name,
      password,
      account_type,
      accepted_terms,
    });

    sendSuccess(
      res,
      {
        verification_id: result.verification_id,
        message: 'OTP sent to your phone number',
      },
      'Registration successful. Please verify your phone number',
      201
    );
  } catch (error: any) {
    logger.error('Registration error:', error);
    sendError(res, error.message || 'Registration failed', 400);
  }
};

/**
 * Verify OTP
 * POST /api/v1/auth/verify-otp
 */
export const verifyOTP = async (req: Request, res: Response) => {
  try {
    const { verification_id, otp } = req.body;

    const tokens = await authService.verifyOTP({
      verification_id,
      otp,
    });

    sendSuccess(res, tokens, 'Phone number verified successfully');
  } catch (error: any) {
    logger.error('OTP verification error:', error);
    auditService
      .recordFailedOtp(
        req,
        req.body?.verification_id,
        error.message || 'OTP verification failed'
      )
      .catch(err => {
        logger.error('Failed to record OTP audit:', err);
      });
    riskService.recordFailedOtp(req.body?.verification_id).catch(err => {
      logger.error('Failed to record OTP risk:', err);
    });
    sendError(res, error.message || 'OTP verification failed', 400);
  }
};

const NOT_ON_TEAM = "This account isn't on the Gadgets Bidding team. Use your work email.";

/**
 * Tokens out. The apps get them in the body. The admin dashboard (`X-Auth-Mode: cookie`) gets them
 * as httpOnly cookies and only { user, csrf_token } in the body, so page scripts never see a token.
 * Cookie sessions are for the team only: anyone else is signed out again and refused.
 * A 2-step challenge (no tokens yet) goes out as it is.
 */
export const sendSession = async (req: Request, res: Response, result: any, message?: string, status = 200) => {
  if (!wantsCookies(req) || typeof result?.access_token !== 'string') {
    return sendSuccess(res, result, message, status);
  }
  const { access_token, refresh_token, ...rest } = result;
  let sid: string | undefined;
  try {
    sid = verifyAccessToken(access_token).sid;
  } catch {
    sid = undefined;
  }
  if (result.user?.role !== 'admin' || !sid || typeof refresh_token !== 'string') {
    if (typeof refresh_token === 'string') await authService.logoutUser(refresh_token).catch(() => {});
    return sendError(res, NOT_ON_TEAM, 403);
  }
  setSessionCookies(req, res, { access_token, refresh_token });
  return sendSuccess(res, { ...rest, csrf_token: csrfTokenFor(sid) }, message, status);
};

/** Every admin sign-in goes in the audit log (the sign-in page promises it). */
const recordAdminSignIn = (req: Request, result: any) => {
  const user = result?.user;
  if (user?.role !== 'admin') return;
  auditService.recordAuditEventSafe({
    req,
    userId: user.id,
    action: 'admin_sign_in',
    resourceType: 'auth',
    resourceId: user.id,
  });
};

/**
 * Login user
 * POST /api/v1/auth/login
 */
export const login = async (req: Request, res: Response) => {
  try {
    const { identifier, password, account_type, device_id, device_label } = req.body;

    const tokens = await authService.loginUser({
      identifier,
      password,
      account_type,
      device_id,
      device_label,
      client: clientOf(req),
    });
    recordAdminSignIn(req, tokens);

    await sendSession(req, res, tokens, 'Login successful');
  } catch (error: any) {
    logger.error('Login error:', error);
    auditService
      .recordFailedLogin(
        req,
        req.body?.identifier,
        error.message || 'Login failed'
      )
      .catch(err => {
        logger.error('Failed to record login audit:', err);
      });
    if (error instanceof authService.AccountPausedError) {
      return res.status(403).json({ success: false, error: error.message, code: error.code, data: error.details });
    }
    sendError(res, error.message || 'Login failed', 401);
  }
};

/**
 * Login with Google or Apple
 * POST /api/v1/auth/social
 */
export const socialLogin = async (req: Request, res: Response) => {
  try {
    const { provider, id_token, account_type, accepted_terms, device_id, device_label } = req.body;

    // Tokens, or a 2-step challenge (same shape as POST /auth/login) finished by POST /auth/login/2fa.
    const tokens = await authService.socialLogin({
      provider,
      id_token,
      account_type,
      accepted_terms,
      device_id,
      device_label,
      client: clientOf(req),
    });
    recordAdminSignIn(req, tokens);

    await sendSession(req, res, tokens, 'Login successful');
  } catch (error: any) {
    logger.error('Social login error:', error);
    if (error instanceof authService.AccountPausedError) {
      return res.status(403).json({ success: false, error: error.message, code: error.code, data: error.details });
    }
    // No client IDs set for that provider: the server refuses it rather than trust any app's token.
    if (error instanceof SocialSignInUnavailableError) {
      return sendError(res, error.message, error.status);
    }
    // An account has this email but one side hasn't verified it: password, then link in Settings.
    if (error instanceof authService.SocialLinkRefusedError) {
      return res.status(error.status).json({ success: false, error: error.message, code: error.code });
    }
    sendError(res, error.message || 'Social login failed', 401);
  }
};

/**
 * Refresh access token
 * POST /api/v1/auth/refresh-token
 */
export const refreshToken = async (req: Request, res: Response) => {
  try {
    const fromBody = typeof req.body?.refresh_token === 'string' ? req.body.refresh_token.trim() : '';
    if (fromBody) {
      const result = await authService.refreshAccessToken(fromBody);
      return sendSuccess(res, { access_token: result.access_token, refresh_token: result.refresh_token }, 'Token refreshed successfully');
    }

    // The admin dashboard: its refresh token is in a cookie; the new access token goes back in one.
    const fromCookie = readCookie(req, REFRESH_COOKIE);
    if (!fromCookie) return sendError(res, 'Sign in again.', 401);
    const sid = await authService.sessionIdOf(fromCookie);
    if (!sid || !csrfMatches(sid, req.get(CSRF_HEADER))) {
      return res.status(403).json({ success: false, error: CSRF_FAILED, code: 'CSRF_FAILED' });
    }
    const result = await authService.refreshAccessToken(fromCookie);
    if (result.role !== 'admin') {
      clearSessionCookies(req, res);
      return sendError(res, 'Sign in again.', 401);
    }
    setAccessCookie(req, res, result.access_token);
    sendSuccess(res, { csrf_token: csrfTokenFor(result.sid) }, 'Token refreshed successfully');
  } catch (error: any) {
    logger.error('Token refresh error:', error);
    sendError(res, error.message || 'Token refresh failed', 401);
  }
};

/**
 * Logout user
 * POST /api/v1/auth/logout — { refresh_token } from the apps; the dashboard's is in its cookie
 */
export const logout = async (req: Request, res: Response) => {
  try {
    const fromBody = typeof req.body?.refresh_token === 'string' ? req.body.refresh_token.trim() : '';
    const fromCookie = readCookie(req, REFRESH_COOKIE);
    if (!fromBody && !fromCookie && !wantsCookies(req)) return sendError(res, 'Refresh token is required', 400);

    const token = fromBody || fromCookie;
    if (token) await authService.logoutUser(token);
    // Signing out of the dashboard always clears its cookies, even when the session was already gone.
    if (fromCookie || wantsCookies(req)) clearSessionCookies(req, res);

    sendSuccess(res, null, 'Logout successful');
  } catch (error: any) {
    logger.error('Logout error:', error);
    sendError(res, error.message || 'Logout failed', 400);
  }
};

/** GET /api/v1/auth/csrf — the CSRF token for this session (the dashboard lost its copy). */
export const csrf = async (req: Request, res: Response) => {
  if (!req.user?.sid) return sendError(res, 'Sign in again.', 401);
  sendSuccess(res, { csrf_token: csrfTokenFor(req.user.sid) });
};

/**
 * Resend OTP
 * POST /api/v1/auth/resend-otp
 */
export const resendOTP = async (req: Request, res: Response) => {
  try {
    const identifier = req.body.identifier || req.body.phone_number;

    const result = await authService.resendOTP(identifier);

    sendSuccess(res, result, 'A new verification code has been sent');
  } catch (error: any) {
    logger.error('Resend OTP error:', error);
    sendError(res, error.message || 'Failed to resend OTP', 400);
  }
};

/**
 * Get current user profile
 * GET /api/v1/auth/me
 */
export const getCurrentUser = async (req: Request, res: Response) => {
  try {
    if (!req.user) {
      return sendError(res, 'User not authenticated', 401);
    }

    // In a real app, you'd fetch the full user from database
    // For now, return the user from token
    sendSuccess(res, req.user, 'User profile retrieved successfully');
  } catch (error: any) {
    logger.error('Get current user error:', error);
    sendError(res, error.message || 'Failed to get user profile', 400);
  }
};

/* ---------- Email-first buyer sign-up ---------- */

/** POST /api/v1/auth/signup/email — email a 6-digit code to start sign-up */
export const signupStart = async (req: Request, res: Response) => {
  try {
    const result = await authService.startEmailSignup(req.body.email);
    sendSuccess(res, result, 'We sent you a 6-digit code', 201);
  } catch (error: any) {
    sendError(res, error.message || 'Could not start sign-up', 400);
  }
};

/** POST /api/v1/auth/signup/verify — confirm the emailed code */
export const signupVerify = async (req: Request, res: Response) => {
  try {
    const result = await authService.verifyEmailSignup(req.body);
    sendSuccess(res, result, 'Email confirmed');
  } catch (error: any) {
    sendError(res, error.message || 'Could not confirm the code', 400);
  }
};

/** POST /api/v1/auth/signup/resend — send a fresh code */
export const signupResend = async (req: Request, res: Response) => {
  try {
    const result = await authService.resendEmailSignup(req.body.verification_id);
    sendSuccess(res, result, 'A new code is on its way');
  } catch (error: any) {
    sendError(res, error.message || 'Could not resend the code', 400);
  }
};

/** GET /api/v1/auth/username-available?username= */
export const usernameAvailable = async (req: Request, res: Response) => {
  try {
    const available = await authService.isUsernameAvailable(String(req.query.username || ''));
    sendSuccess(res, { available });
  } catch (error: any) {
    sendError(res, error.message || 'Could not check that username', 400);
  }
};

/** POST /api/v1/auth/signup/complete — create the account and sign in */
export const signupComplete = async (req: Request, res: Response) => {
  try {
    const tokens = await authService.completeEmailSignup(req.body);
    sendSuccess(res, tokens, 'Account created', 201);
  } catch (error: any) {
    logger.error('Email sign-up error:', error);
    sendError(res, error.message || 'Could not create your account', 400);
  }
};

/** POST /api/v1/auth/login/2fa — finish a 2-step sign-in with the emailed, texted or app code */
export const loginTwoFactor = async (req: Request, res: Response) => {
  try {
    const { verification_id, otp, account_type, device_id, device_label } = req.body;
    const tokens = await authService.completeTwoFactorLogin({
      verification_id,
      otp,
      account_type,
      device_id,
      device_label,
      client: clientOf(req),
    });
    recordAdminSignIn(req, tokens);
    await sendSession(req, res, tokens, 'Login successful');
  } catch (error: any) {
    // The code is dead: say so with a code, so the app can send them back to email + password.
    if (error?.code === 'TOO_MANY_ATTEMPTS') {
      res.status(401).json({ success: false, error: error.message, code: error.code });
      return;
    }
    sendError(res, error.message || 'Login failed', 401);
  }
};

/** The "Confirm it's you" token a sensitive request carries (POST /auth/reauth). */
const reauthOf = (req: Request) => ({ token: req.body?.reauth_token, sid: req.user?.sid });

/** PUT /api/v1/auth/2fa { enabled, reauth_token } — turn 2-step sign-in on or off */
export const setTwoFactor = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    const result = await authService.setTwoFactor(req.user.user_id, req.body.enabled === true, reauthOf(req));
    sendSuccess(res, result, result.two_factor_enabled ? '2-step sign-in is on' : '2-step sign-in is off');
  } catch (error: any) {
    sendError(res, error.message || 'Could not change 2-step sign-in', 400);
  }
};

/** GET /api/v1/auth/2fa — { enabled, method, email_hint, sms_phone_hint } */
export const getTwoFactor = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    sendSuccess(res, await twoFactorService.getTwoFactorStatus(req.user.user_id));
  } catch (error: any) {
    sendError(res, error.message || "Couldn't load 2-step sign-in", 400);
  }
};

/** POST /api/v1/auth/2fa/setup { method: 'totp' | 'sms', reauth_token } */
export const setupTwoFactor = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    const method = req.body.method as twoFactorService.SetupMethod;
    const result = await twoFactorService.startTwoFactorSetup(req.user.user_id, method, reauthOf(req));
    sendSuccess(res, result, method === 'totp' ? 'Add this key to your authenticator app' : 'We texted you a code');
  } catch (error: any) {
    sendError(res, error.message || "Couldn't start 2-step sign-in", 400);
  }
};

/**
 * POST /api/v1/auth/2fa/confirm { method, code, verification_id?, backup_codes? } — turns 2-step on,
 * returns the user (plus the first backup codes when asked for, app only)
 */
export const confirmTwoFactor = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    const { method, code, verification_id } = req.body;
    const user = await twoFactorService.confirmTwoFactorSetup(
      req.user.user_id,
      { method, code, verification_id, backup_codes: req.body.backup_codes === true },
      req.user.sid
    );
    auditService.recordAuditEventSafe({
      req,
      userId: req.user.user_id,
      action: 'two_factor_enabled',
      resourceType: 'auth',
      resourceId: req.user.user_id,
    });
    if (user.backup_codes) {
      auditService.recordAuditEventSafe({
        req,
        userId: req.user.user_id,
        action: 'backup_codes_made',
        resourceType: 'user',
        resourceId: req.user.user_id,
        changes: { count: user.backup_codes.length } as never,
      });
    }
    sendSuccess(res, user, '2-step sign-in is on');
  } catch (error: any) {
    sendError(res, error.message || "Couldn't turn on 2-step sign-in", 400);
  }
};

/**
 * POST /api/v1/auth/2fa/backup-codes { reauth_token } — a new set of backup codes (authenticator
 * 2-step only); the old ones stop working. → { codes }, shown once.
 */
export const newBackupCodes = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    const result = await twoFactorService.newBackupCodes(req.user.user_id, reauthOf(req));
    auditService.recordAuditEventSafe({
      req,
      userId: req.user.user_id,
      action: 'backup_codes_made',
      resourceType: 'user',
      resourceId: req.user.user_id,
      changes: { count: result.codes.length } as never,
    });
    sendSuccess(res, result, 'New backup codes made');
  } catch (error: any) {
    sendError(res, error.message || "Couldn't make new backup codes", 400);
  }
};

/* ---------- Confirm it's you (before a sensitive change) ---------- */

/** GET /api/v1/auth/reauth — { two_factor_method, email_code, email_hint } */
export const reauthOptions = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    sendSuccess(res, await reauthService.reauthOptions(req.user.user_id));
  } catch (error: any) {
    sendError(res, error.message || 'Couldn’t load that. Try again.', 400);
  }
};

/**
 * POST /api/v1/auth/reauth — { password } | { email_code: true } | { reauth_id, code }
 * → { reauth_token, expires_in } or { code_required, reauth_id, method, email_hint | phone_hint }
 */
export const reauth = async (req: Request, res: Response) => {
  try {
    if (!req.user) return sendError(res, 'User not authenticated', 401);
    sendSuccess(res, await reauthService.confirmItsYou(req.user.user_id, req.user.sid, req.body ?? {}));
  } catch (error: any) {
    sendError(res, error.message || 'That didn’t work. Try again.', 400);
  }
};

/* ---------- Password reset ---------- */

/** POST /api/v1/auth/password/forgot — email a 6-digit reset code (same answer for unknown emails) */
export const passwordForgot = async (req: Request, res: Response) => {
  try {
    const result = await authService.startPasswordReset(req.body.email);
    sendSuccess(res, result, 'If that email has an account, we sent it a code', 201);
  } catch (error: any) {
    sendError(res, error.message || 'Could not start the reset', 400);
  }
};

/** POST /api/v1/auth/password/verify — confirm the emailed code */
export const passwordVerify = async (req: Request, res: Response) => {
  try {
    const result = await authService.verifyPasswordReset(req.body);
    sendSuccess(res, result, 'Code confirmed');
  } catch (error: any) {
    sendError(res, error.message || 'Could not confirm the code', 400);
  }
};

/** POST /api/v1/auth/password/resend — send a fresh code */
export const passwordResend = async (req: Request, res: Response) => {
  try {
    const result = await authService.resendPasswordReset(req.body.verification_id);
    sendSuccess(res, result, 'A new code is on its way');
  } catch (error: any) {
    sendError(res, error.message || 'Could not resend the code', 400);
  }
};

/** POST /api/v1/auth/password/reset — set the new password */
export const passwordReset = async (req: Request, res: Response) => {
  try {
    const result = await authService.completePasswordReset(req.body);
    sendSuccess(res, result, 'Password changed');
  } catch (error: any) {
    sendError(res, error.message || 'Could not change your password', 400);
  }
};
