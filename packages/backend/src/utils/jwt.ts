import crypto from 'crypto';
import jwt, { SignOptions } from 'jsonwebtoken';
import config from '../config';

export interface JwtPayload {
  user_id: string;
  phone_number: string;
  role: string;
  full_name?: string;
  /** The refresh_tokens row this session belongs to (signing out a device ends its access tokens too). */
  sid?: string;
}

/**
 * Generate access token (short-lived). Team members' tokens are shorter (JWT_ADMIN_ACCESS_EXPIRY,
 * 15m) than the apps' (JWT_ACCESS_EXPIRY, 1h): both refresh on a 401, and a session that's signed
 * out ends at once anyway (`sid`, checked by authenticate).
 */
export const generateAccessToken = (payload: JwtPayload): string => {
  const options: SignOptions = {
    expiresIn: accessExpiryFor(payload.role) as any, // JWT time strings: '15m', '1h'
  };
  return jwt.sign(payload, config.jwt.secret, options);
};

/** How long an access token for this role lasts. */
export const accessExpiryFor = (role?: string): string =>
  role === 'admin' ? config.jwt.adminAccessExpiry : config.jwt.accessExpiry;

/**
 * Generate refresh token (long-lived)
 * Uses JWT time strings like '30d', etc.
 */
export const generateRefreshToken = (payload: JwtPayload): string => {
  const options: SignOptions = {
    expiresIn: config.jwt.refreshExpiry as any, // e.g., '30d' - JWT accepts string time formats
    // jwt.sign is deterministic for identical payload+secret+iat, so two
    // requests issuing a token for the same user within the same second
    // would otherwise produce byte-identical tokens and collide on the
    // refresh_tokens.token unique constraint.
    jwtid: crypto.randomUUID(),
  };
  return jwt.sign(payload, config.jwt.refreshSecret, options);
};

/**
 * Verify access token
 */
export const verifyAccessToken = (token: string): JwtPayload => {
  try {
    return jwt.verify(token, config.jwt.secret) as JwtPayload;
  } catch (error) {
    throw new Error('Invalid or expired access token');
  }
};

/**
 * Verify refresh token
 */
export const verifyRefreshToken = (token: string): JwtPayload => {
  try {
    return jwt.verify(token, config.jwt.refreshSecret) as JwtPayload;
  } catch (error) {
    throw new Error('Invalid or expired refresh token');
  }
};

/**
 * Decode token without verification (for debugging)
 */
export const decodeToken = (token: string): any => {
  return jwt.decode(token);
};
