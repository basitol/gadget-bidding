/**
 * Runs before every unit test file, before any app module loads config.
 *
 * Unit tests need no Postgres, Redis, network or real keys:
 * - .env is never loaded (dotenv is stubbed in jest.config.js); these are the only values.
 * - Every key that could send an SMS, email, push or payment is blank or a dummy.
 * - The database URL points at a closed local port, so a test that reaches Postgres by mistake
 *   fails at once instead of touching a real database.
 * - Any HTTP request a test didn't mock (axios or fetch) throws.
 */

const blank = [
  'RESEND_API_KEY',
  'TERMII_API_KEY',
  'EXPO_ACCESS_TOKEN',
  'MONNIFY_API_KEY',
  'MONNIFY_SECRET_KEY',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'REDIS_URL',
  'TWO_FACTOR_KEY',
  'GOOGLE_CLIENT_IDS',
  'APPLE_CLIENT_IDS',
];
for (const name of blank) process.env[name] = '';

Object.assign(process.env, {
  NODE_ENV: 'test',
  APP_ENV: 'test',
  LOG_LEVEL: 'error',
  PUSH_NOTIFICATIONS_DISABLED: 'true',
  SELLER_PAYOUTS_LIVE: 'false',
  PAYSTACK_SECRET_KEY: 'sk_test_unit_dummy',
  PAYSTACK_PUBLIC_KEY: 'pk_test_unit_dummy',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/no_database_in_unit_tests',
  JWT_SECRET: 'unit-test-jwt-secret-not-a-real-secret',
  JWT_REFRESH_SECRET: 'unit-test-refresh-secret-not-a-real-secret',
});

const blocked = target => {
  throw new Error(`Unit tests make no network calls: ${target} was not mocked`);
};

// axios carries Paystack, Termii and Expo push calls. A test that wants a response mocks axios.
require('axios').interceptors.request.use(cfg => blocked(`${(cfg.method || 'get').toUpperCase()} ${cfg.url}`));

// fetch (Resend's SDK and anything else).
globalThis.fetch = async input => blocked(typeof input === 'string' ? input : String(input && input.url));
