import crypto from 'crypto';
import config from '../../../config';

/**
 * "Unsubscribe from bid alerts" links: the user id plus an HMAC of it, keyed from JWT_SECRET.
 * No expiry (old emails keep working); it can only turn bid alerts off for that one account.
 */
const SCOPE = 'bid_alerts';

const key = () => crypto.createHmac('sha256', config.jwt.secret).update('email-unsubscribe:v1').digest();

export const unsubscribeToken = (userId: string): string =>
  crypto.createHmac('sha256', key()).update(`${SCOPE}:${userId}`).digest('base64url').slice(0, 32);

export const verifyUnsubscribe = (userId: unknown, token: unknown): userId is string => {
  if (typeof userId !== 'string' || typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(userId)) return false;
  const want = Buffer.from(unsubscribeToken(userId));
  const got = Buffer.from(token);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};

export const unsubscribeUrl = (userId: string): string =>
  `${config.backendUrl.replace(/\/+$/, '')}/email/unsubscribe?u=${encodeURIComponent(userId)}&t=${unsubscribeToken(userId)}`;
