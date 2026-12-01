/**
 * The unit-test sandbox itself (jest.config.js + jest/setup-env.js). packages/backend/.env holds
 * live Termii and Resend keys: unit tests must never load them, reach a database or the network.
 */
import axios from 'axios';
import dotenv from 'dotenv';
import config from './index';

describe('unit test sandbox', () => {
  it('never loads packages/backend/.env', () => {
    expect(dotenv.config({ path: `${__dirname}/../../.env` }).parsed).toEqual({});
  });

  it('has no key that could text, email or push anyone, and only a dummy Paystack test key', () => {
    expect(config.termii.apiKey).toBe('');
    expect(config.email.resendApiKey).toBe('');
    expect(process.env.EXPO_ACCESS_TOKEN).toBe('');
    expect(process.env.PUSH_NOTIFICATIONS_DISABLED).toBe('true');
    expect(config.paystack.secretKey).toBe('sk_test_unit_dummy');
    expect(process.env.SELLER_PAYOUTS_LIVE).toBe('false');
  });

  it('points the database at a closed local port and leaves Redis off', () => {
    expect(config.database.url).toMatch(/@127\.0\.0\.1:1\//);
    expect(config.redis.url).toBe('');
  });

  it('refuses HTTP through axios and fetch', async () => {
    await expect(axios.get('https://api.paystack.co/bank')).rejects.toThrow(/no network calls/);
    await expect(fetch('https://api.resend.com/emails')).rejects.toThrow(/no network calls/);
  });
});
