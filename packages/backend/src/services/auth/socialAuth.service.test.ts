/**
 * Google / Apple token checks (ROADMAP #20). Both fail closed: with no client IDs set, sign-in is
 * refused before Google or Apple is called, because `aud` can't be checked and a token minted for
 * any other app would pass. axios is mocked: nothing is sent; Apple tokens are signed with a key
 * made here and served as a fake JWKS.
 */

const mockGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';
import config from '../../config';
import { SocialSignInUnavailableError, verifyAppleIdToken, verifyGoogleIdToken } from './socialAuth.service';

const GOOGLE_CLIENT = 'our-app.apps.googleusercontent.com';
const APPLE_CLIENT = 'com.gadgetbid.app';

/** What Google's tokeninfo answers for a good token from our app. */
const googleInfo = (over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: GOOGLE_CLIENT,
  sub: 'google-user-1',
  email: 'ada@example.com',
  email_verified: 'true',
  name: 'Ada Obi',
  picture: 'https://example.com/ada.png',
  ...over,
});

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };

/** An Apple identity token signed with our test key (Apple's real keys are never fetched). */
const appleToken = (over: Record<string, unknown> = {}) =>
  jwt.sign(
    { iss: 'https://appleid.apple.com', aud: APPLE_CLIENT, sub: 'apple-user-1', email: 'ada@example.com', ...over },
    privateKey,
    { algorithm: 'RS256', keyid: KID, expiresIn: '5m' }
  );

const saved = { google: config.google.clientIds, apple: config.apple.clientIds };

beforeEach(() => {
  config.google.clientIds = [GOOGLE_CLIENT];
  config.apple.clientIds = [APPLE_CLIENT];
  mockGet.mockImplementation(async (url: string) => {
    if (url.includes('appleid.apple.com/auth/keys')) {
      return { data: { keys: [{ kty: 'RSA', kid: KID, alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e }] } };
    }
    return { data: googleInfo() };
  });
});

afterAll(() => {
  config.google.clientIds = saved.google;
  config.apple.clientIds = saved.apple;
});

describe('fail closed when client IDs are unset', () => {
  it('refuses Google sign-in and never calls Google', async () => {
    config.google.clientIds = [];
    const attempt = verifyGoogleIdToken('any-google-token');
    await expect(attempt).rejects.toBeInstanceOf(SocialSignInUnavailableError);
    await expect(verifyGoogleIdToken('any-google-token')).rejects.toThrow(
      "Google sign-in isn't available right now. Log in with your email instead."
    );
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('refuses Apple sign-in and never calls Apple', async () => {
    config.apple.clientIds = [];
    await expect(verifyAppleIdToken(appleToken())).rejects.toBeInstanceOf(SocialSignInUnavailableError);
    await expect(verifyAppleIdToken(appleToken())).rejects.toThrow(
      "Apple sign-in isn't available right now. Log in with your email instead."
    );
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('answers 503 (a server setting, not a bad credential)', () => {
    expect(new SocialSignInUnavailableError('google').status).toBe(503);
  });

  it('one provider unset does not switch off the other', async () => {
    config.apple.clientIds = [];
    await expect(verifyGoogleIdToken('t')).resolves.toMatchObject({ provider: 'google' });
  });
});

describe('Google', () => {
  it('accepts a token from Google for our client', async () => {
    await expect(verifyGoogleIdToken('t')).resolves.toEqual({
      provider: 'google',
      providerUserId: 'google-user-1',
      email: 'ada@example.com',
      emailVerified: true,
      fullName: 'Ada Obi',
      avatarUrl: 'https://example.com/ada.png',
    });
  });

  it('accepts either issuer Google uses', async () => {
    mockGet.mockResolvedValueOnce({ data: googleInfo({ iss: 'accounts.google.com' }) });
    await expect(verifyGoogleIdToken('t')).resolves.toMatchObject({ providerUserId: 'google-user-1' });
  });

  it('accepts any of several configured client IDs (web, iOS, Android)', async () => {
    config.google.clientIds = ['web-client', GOOGLE_CLIENT, 'android-client'];
    await expect(verifyGoogleIdToken('t')).resolves.toMatchObject({ provider: 'google' });
  });

  it('refuses a token minted for another app (wrong aud)', async () => {
    mockGet.mockResolvedValueOnce({ data: googleInfo({ aud: 'someone-elses-app.apps.googleusercontent.com' }) });
    await expect(verifyGoogleIdToken('t')).rejects.toThrow('Google token issued for an unknown client');
  });

  it('refuses a token with no aud', async () => {
    mockGet.mockResolvedValueOnce({ data: googleInfo({ aud: undefined }) });
    await expect(verifyGoogleIdToken('t')).rejects.toThrow('Google token issued for an unknown client');
  });

  it.each([['https://evil.example.com'], ['accounts.google.com.evil.example'], [undefined]])(
    'refuses a token from another issuer (%p)',
    async iss => {
      mockGet.mockResolvedValueOnce({ data: googleInfo({ iss }) });
      await expect(verifyGoogleIdToken('t')).rejects.toThrow('Google token issued by an unknown issuer');
    }
  );

  it('keeps the email only when Google says it is verified', async () => {
    mockGet.mockResolvedValueOnce({ data: googleInfo({ email_verified: 'false' }) });
    await expect(verifyGoogleIdToken('t')).resolves.toMatchObject({ email: undefined, emailVerified: false });
  });
});

describe('Apple', () => {
  it('accepts a correctly signed token for our client', async () => {
    await expect(verifyAppleIdToken(appleToken())).resolves.toEqual({
      provider: 'apple',
      providerUserId: 'apple-user-1',
      email: 'ada@example.com',
      emailVerified: false,
    });
  });

  it('says whether Apple verified the email (true or "true")', async () => {
    await expect(verifyAppleIdToken(appleToken({ email_verified: true }))).resolves.toMatchObject({ emailVerified: true });
    await expect(verifyAppleIdToken(appleToken({ email_verified: 'true' }))).resolves.toMatchObject({ emailVerified: true });
    await expect(verifyAppleIdToken(appleToken({ email_verified: 'false' }))).resolves.toMatchObject({ emailVerified: false });
  });

  it('refuses a token minted for another app (wrong aud)', async () => {
    await expect(verifyAppleIdToken(appleToken({ aud: 'com.someone.else' }))).rejects.toThrow(
      'Apple token issued for an unknown client'
    );
  });

  it('refuses a token from another issuer', async () => {
    await expect(verifyAppleIdToken(appleToken({ iss: 'https://evil.example.com' }))).rejects.toThrow(
      'Apple token issued by an unknown issuer'
    );
  });

  it('refuses a token signed with a different key', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const forged = jwt.sign({ iss: 'https://appleid.apple.com', aud: APPLE_CLIENT, sub: 'x' }, other, {
      algorithm: 'RS256',
      keyid: KID,
    });
    await expect(verifyAppleIdToken(forged)).rejects.toThrow('Apple identity token signature invalid');
  });

  it('refuses an expired token', async () => {
    const expired = jwt.sign(
      { iss: 'https://appleid.apple.com', aud: APPLE_CLIENT, sub: 'x', exp: Math.floor(Date.now() / 1000) - 60 },
      privateKey,
      { algorithm: 'RS256', keyid: KID }
    );
    await expect(verifyAppleIdToken(expired)).rejects.toThrow('Apple identity token signature invalid');
  });

  it('refuses a token whose key Apple does not list', async () => {
    const unknownKid = jwt.sign({ iss: 'https://appleid.apple.com', aud: APPLE_CLIENT, sub: 'x' }, privateKey, {
      algorithm: 'RS256',
      keyid: 'not-listed',
    });
    await expect(verifyAppleIdToken(unknownKid)).rejects.toThrow('Apple signing key not found');
  });
});
