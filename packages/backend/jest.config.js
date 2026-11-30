/**
 * Backend unit tests: `pnpm --filter @gadget-bidding/backend test`.
 *
 * Pure logic only — no Postgres, Redis or network (jest/setup-env.js blocks HTTP, points the
 * database at a closed port and never lets .env load). Database-backed money checks live in the
 * payment E2E harness instead (src/scripts/payment-e2e.ts, `pnpm test:payments:e2e`).
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/src/generated/', '<rootDir>/src/scripts/'],
  modulePathIgnorePatterns: ['<rootDir>/dist/'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
  // packages/backend/.env holds live keys (Termii, Resend): unit tests never read it.
  moduleNameMapper: {
    '^dotenv$': '<rootDir>/jest/dotenv-stub.js',
    '^dotenv/config$': '<rootDir>/jest/dotenv-stub.js',
  },
  setupFiles: ['<rootDir>/jest/setup-env.js'],
  clearMocks: true,
};
