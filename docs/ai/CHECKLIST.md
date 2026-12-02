# Verification checklist

Prove a change works before it's approved. "It compiles" is step one, not the finish line. Report what you ran and what you couldn't run — never claim a check you skipped.

## 1. Always (every diff)

Run from the repo root.

- [ ] **Type-check every package** (backend, mobile, admin, web, shared):
  ```bash
  pnpm -r type-check
  ```
- [ ] **Lint backend** (clean as of 2026-11-28 — keep it at zero):
  ```bash
  pnpm --filter @gadget-bidding/backend lint
  ```
- [ ] **Backend unit tests** (jest; 257 tests in ~12 s; no database, Redis or network):
  ```bash
  pnpm --filter @gadget-bidding/backend test
  ```
  Tests sit next to the code as `packages/backend/src/**/*.test.ts` (left out of `tsc` builds; ts-jest type-checks them). They never read `.env`, every key is a dummy, and any HTTP call a test didn't mock throws (`packages/backend/jest/setup-env.js`). Pure rules only: `placeBid` rules and lock order, kobo conversions and webhook signatures, idempotency request hashing, the 6 pm schedule and payout pause, payout references and blocks, platform fee bands, Google/Apple token checks and the shared sign-in gate (password vs social parity, 2-step challenge), the 5-guess limit on every code and "Confirm it's you" on every sensitive change (`authCodes.test.ts`). Anything that needs Postgres goes in the harness below. `pnpm test` fails if no tests are found.
- [ ] **Diff review:** `git diff --stat` touches only files the task needed. No stray edits to generated files, lockfile, `.env`, or someone else's in-progress work.
- [ ] **No secrets** in the diff (keys, passwords, QA credentials, real phone numbers/emails).
- [ ] **[CONSTRAINTS.md](CONSTRAINTS.md)** — nothing on the blacklist was touched.

Multi-server proof (ROADMAP #14; two real instances, a throwaway `_multi_e2e` database and a spare Redis DB; run after touching jobs, sockets, locks or rate limits):

```bash
cd packages/backend
MULTI_E2E_DATABASE_URL="postgresql://$(whoami)@localhost:5432/gadget_bidding_multi_e2e" \
MULTI_E2E_REDIS_URL=redis://localhost:6379/7 pnpm test:multi-instance
```

Automated tests: the database-backed **payment E2E harness** (27 checks: funding, order payment, refunds, payout release, missed payment incl. 3 misses → 30-day pause, simultaneous bids, buy-now, auction end, order notify, idempotency-key replays through the real HTTP API for fund, wallet pay, saved-card pay, withdraw and bid, and the 6 pm payout run: batching and charges, blocked sellers, repeat/overlapping/two-server runs, settling by hand, and live Paystack transfers incl. refused and stuck ones). Paystack is answered in-process and SMS/email/push keys are blanked, so nothing leaves the machine. Run it for any money, bidding, order or payout change (locally the URL needs your Postgres user: `postgresql://$(whoami)@localhost:5432/…`):
```bash
createdb gadget_bidding_payment_e2e
```
```bash
cd packages/backend && PAYMENT_E2E_DATABASE_URL="postgresql://localhost:5432/gadget_bidding_payment_e2e" pnpm test:payments:e2e
```
Auth codes against Postgres (run for any change to code checks, `codeAttempts.ts` or `reauth.service.ts`; throwaway DB only, nothing is sent): parallel guesses get at most 5 compares and the code is dead after.
```bash
cd packages/backend && export DATABASE_URL="postgresql://$(whoami)@localhost:5432/gadget_bidding_payment_e2e" RESEND_API_KEY= TERMII_API_KEY= EXPO_ACCESS_TOKEN= PUSH_NOTIFICATIONS_DISABLED=true REDIS_URL= && pnpm exec prisma migrate deploy && pnpm exec ts-node --transpile-only src/scripts/code-attempts-e2e.ts
```
Everything else is checked by running it (§3–§5).

**CI** (`.github/workflows/ci.yml`, GitHub Actions, on every pull request and every push to `main`) runs, in one job: `pnpm install --frozen-lockfile`, `prisma generate`, `pnpm -r type-check`, backend lint, backend unit tests, and the payment E2E harness against a throwaway `postgres:16` service (session time zone UTC; locally it's Lagos, and the harness passes in both). Dummy env values only, no secrets. The check is required on `main` (branch protection): a PR can't merge until it's green.

## 2. If you touched…

| Area | Also do |
| --- | --- |
| `packages/shared` | `pnpm --filter @gadget-bidding/shared build`, then re-run both type-checks (backend and mobile consume `dist/`). |
| `schema.prisma` | New migration folder in `prisma/migrations` (never edit an applied one) → `cd packages/backend && pnpm exec prisma validate && pnpm prisma:generate && pnpm db:migrate` locally. For risky ones: `pnpm db:validate:empty` against a `_migration_test` DB. |
| A DB CHECK-constrained column (statuses, verification types) | Confirm the value is allowed by the constraint in the migration SQL, not just the Prisma enum/string. |
| Money (wallet, holds, orders, payouts, refunds, webhooks) | Walk the flow in [FLOW.md](FLOW.md); confirm it's inside a transaction, idempotent on replay, and can't go negative. Run the payment E2E harness (§1) and add a check for the new behaviour. Paystack: `docs/paystack-sandbox-runbook.md`. |
| Anything returned to buyers or sellers | Identity masking still holds: buyers see seller CV code only; sellers never see buyer name/address; device identifier never leaves admin. |
| Raw SQL with timestamps | UTC-vs-Lagos session TZ handled (see DECISIONS.md › Auctions). |
| Mobile native module / `app.json` / config plugin | Needs a new dev build; confirm the JS still loads on an old build (lazy require). |
| UI (mobile, admin, emails) | Matches `docs/DESIGN_GUIDE.md` tokens exactly; copy follows AGENTS.md tone rules (no raw enums, no exclamation marks, no emoji). |
| Admin routes / socket events | Admin guard (`adminOnly`) and rate limit applied; dashboard `api.ts` updated. |
| Env vars | Added to `.env.example` with a comment and to [ENV.md](ENV.md). Production-critical ones also to `validateEnvironment()`. |

## 3. Backend runtime check

```bash
pnpm dev:backend
```
- [ ] Server starts without errors; `GET /api/v1/health` returns 200 (what Render checks; it fails when Postgres is down).
- [ ] Hit the changed endpoint(s) with curl or the app; check the response shape `{ success, data | error }`.
- [ ] Watch logs for Prisma errors, unhandled rejections, job failures.

## 4. Mobile check

```bash
pnpm dev:mobile
```
- [ ] The changed screen renders on iOS simulator (or device dev build); no red box / yellow box.
- [ ] Happy path + one failure path (offline, validation error, server error) behave.
- [ ] Light and dark appearance both legible.
- [ ] Keyboard doesn't cover inputs/footers (use `GlassKeyboardView` inside `GlassScreen`).

## 5. Admin dashboard check

```bash
pnpm dev:admin
```
- [ ] Page loads at `http://localhost:5173`, data is real (no placeholders), loading/error/empty states render.
- [ ] Browser console has no errors.
- [ ] Optional smoke against a running API: `pnpm --filter @gadget-bidding/backend smoke:admin`.

## 6. Before a commit or PR

- [ ] Every box above that applies is ticked, and the PR description lists what was **not** verified.
- [ ] [HANDOVER.md](HANDOVER.md) updated if the branch state or next steps changed.
- [ ] Non-obvious choices added to [DECISIONS.md](DECISIONS.md); regressions/AI mistakes to [BUGS.md](BUGS.md).

## Before a release

Use the existing runbooks: `docs/launch-checklist.md`, `docs/testing-readiness.md`, `docs/admin-launch-smoke.md`, `docs/production-env-audit.md` (`pnpm env:audit`), `docs/db-readiness.md`.
