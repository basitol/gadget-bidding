import { createPublicKey } from 'crypto';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import config from '../../config';
import logger from '../../utils/logger';

const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
/** Google signs ID tokens as either of these. */
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';

export interface SocialIdentity {
  provider: 'google' | 'apple';
  providerUserId: string;
  email?: string;
  /** The provider says this email is verified (Google / Apple `email_verified`). */
  emailVerified: boolean;
  fullName?: string;
  avatarUrl?: string;
}

/**
 * Google or Apple sign-in is off on this server: no client IDs are set, so a token can't be told
 * apart from one minted for any other app. The controller answers 503.
 */
export class SocialSignInUnavailableError extends Error {
  readonly status = 503;
  constructor(provider: 'google' | 'apple') {
    const name = provider === 'google' ? 'Google' : 'Apple';
    super(`${name} sign-in isn't available right now. Log in with your email instead.`);
  }
}

/** Fail closed: with no client IDs we can't check `aud`, so refuse before calling the provider. */
const requireClientIds = (provider: 'google' | 'apple'): string[] => {
  const ids = provider === 'google' ? config.google.clientIds : config.apple.clientIds;
  if (!ids.length) {
    logger.warn(
      `${provider} sign-in refused: ${provider === 'google' ? 'GOOGLE_CLIENT_IDS' : 'APPLE_CLIENT_IDS'} is not set`
    );
    throw new SocialSignInUnavailableError(provider);
  }
  return ids;
};

/**
 * Verify a Google ID token and return the verified identity.
 * The token must come from Google and be issued for one of the configured client IDs.
 */
export const verifyGoogleIdToken = async (
  idToken: string
): Promise<SocialIdentity> => {
  const clientIds = requireClientIds('google');

  const response = await axios.get(GOOGLE_TOKENINFO_URL, {
    params: { id_token: idToken },
    timeout: 10000,
  });

  const data = response.data as {
    iss?: string;
    aud?: string;
    sub?: string;
    email?: string;
    email_verified?: string;
    name?: string;
    picture?: string;
  };

  if (!data.sub) {
    throw new Error('Invalid Google ID token');
  }

  if (!GOOGLE_ISSUERS.includes(data.iss || '')) {
    throw new Error('Google token issued by an unknown issuer');
  }

  if (!clientIds.includes(data.aud || '')) {
    throw new Error('Google token issued for an unknown client');
  }

  const verified = !!data.email && String(data.email_verified) === 'true';
  return {
    provider: 'google',
    providerUserId: data.sub,
    // An email Google hasn't verified is never used.
    email: verified ? data.email : undefined,
    emailVerified: verified,
    fullName: data.name,
    avatarUrl: data.picture,
  };
};

interface ApplePublicKey {
  kty: string;
  kid: string;
  alg: string;
  n: string;
  e: string;
}

/**
 * Verify an Apple identity token (from Sign in with Apple).
 * Fetches Apple's public keys, validates the RS256 signature, then checks
 * issuer, audience and expiry.
 */
export const verifyAppleIdToken = async (
  idToken: string
): Promise<SocialIdentity> => {
  const clientIds = requireClientIds('apple');

  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded || typeof decoded === 'string' || !decoded.header.kid) {
    throw new Error('Invalid Apple identity token');
  }

  const keysResponse = await axios.get(APPLE_KEYS_URL, { timeout: 10000 });
  const keys = (keysResponse.data as { keys: ApplePublicKey[] }).keys || [];
  const key = keys.find(k => k.kid === decoded.header.kid);

  if (!key) {
    throw new Error('Apple signing key not found');
  }

  let payload: any;
  try {
    // Node builds the RSA key from Apple's JWK (n, e) directly.
    const publicKey = createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' });
    payload = jwt.verify(idToken, publicKey, {
      algorithms: ['RS256'],
    }) as Record<string, any>;
  } catch (error) {
    throw new Error('Apple identity token signature invalid');
  }

  if (payload.iss !== APPLE_ISSUER) {
    throw new Error('Apple token issued by an unknown issuer');
  }

  if (!clientIds.includes(payload.aud)) {
    throw new Error('Apple token issued for an unknown client');
  }

  if (!payload.sub) {
    throw new Error('Invalid Apple identity token');
  }

  const email = typeof payload.email === 'string' && payload.email ? payload.email : undefined;
  return {
    provider: 'apple',
    providerUserId: payload.sub as string,
    email,
    // Apple sends true or "true".
    emailVerified: !!email && String(payload.email_verified) === 'true',
  };
};
