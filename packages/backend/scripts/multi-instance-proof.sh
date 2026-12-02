#!/usr/bin/env bash
# Two-instance proof for ROADMAP #14 (src/scripts/multi-instance-proof.ts). Not part of CI.
#   MULTI_E2E_DATABASE_URL=postgresql://$(whoami)@localhost:5432/gadget_bidding_multi_e2e \
#   MULTI_E2E_REDIS_URL=redis://localhost:6379/7 pnpm test:multi-instance
set -euo pipefail

if [[ -z "${MULTI_E2E_DATABASE_URL:-}" || "$MULTI_E2E_DATABASE_URL" != *"_multi_e2e"* ]]; then
  echo "MULTI_E2E_DATABASE_URL must point to a throwaway database containing _multi_e2e" >&2
  exit 1
fi
if [[ -z "${MULTI_E2E_REDIS_URL:-}" ]]; then
  echo "MULTI_E2E_REDIS_URL is required (a spare logical DB, e.g. redis://localhost:6379/7)" >&2
  exit 1
fi

# Nothing may text, email, push or charge: blank before anything can load a .env.
export RESEND_API_KEY="" TERMII_API_KEY="" EXPO_ACCESS_TOKEN="" PUSH_NOTIFICATIONS_DISABLED=true
export SELLER_PAYOUTS_LIVE=false PAYSTACK_SECRET_KEY=sk_test_multi_e2e_dummy PAYSTACK_PUBLIC_KEY=pk_test_multi_e2e_dummy
export DATABASE_URL="$MULTI_E2E_DATABASE_URL"

pnpm exec prisma migrate deploy
pnpm exec ts-node --transpile-only src/scripts/multi-instance-proof.ts
