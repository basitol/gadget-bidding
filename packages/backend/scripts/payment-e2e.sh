#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${PAYMENT_E2E_DATABASE_URL:-}" ]]; then
  echo "PAYMENT_E2E_DATABASE_URL is required" >&2
  exit 1
fi

if [[ "$PAYMENT_E2E_DATABASE_URL" != *"_payment_e2e"* ]]; then
  echo "Refusing payment E2E: PAYMENT_E2E_DATABASE_URL must point to a throwaway database containing _payment_e2e" >&2
  exit 1
fi

export NODE_ENV=test
export DATABASE_URL="$PAYMENT_E2E_DATABASE_URL"

# The harness also calls the HTTP API (idempotency replay checks). Never text, email or push
# anyone from it (the local Termii and Resend keys are live): these blank the keys before
# dotenv loads .env (dotenv never overrides a variable that's already set).
export RESEND_API_KEY=""
export TERMII_API_KEY=""
export EXPO_ACCESS_TOKEN=""
export PUSH_NOTIFICATIONS_DISABLED=true
# Every request comes from 127.0.0.1: give the per-IP money limiters room for the replay checks.
export RATE_LIMIT_WALLET_FUNDING_MAX_REQUESTS=1000
export RATE_LIMIT_WALLET_WITHDRAWAL_MAX_REQUESTS=1000
export RATE_LIMIT_PAYMENT_VERIFICATION_MAX_REQUESTS=1000
export RATE_LIMIT_BID_MAX_REQUESTS=1000
export RATE_LIMIT_NOTIFICATION_MUTATION_MAX_REQUESTS=1000
export RATE_LIMIT_WRITE_MAX_REQUESTS=5000

pnpm exec prisma migrate deploy
pnpm exec prisma generate
pnpm exec ts-node --transpile-only src/scripts/payment-e2e.ts
