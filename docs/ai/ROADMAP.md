# Roadmap

Small, single-purpose tasks — **one task per prompt/session**. Each has a "done when" so it can be verified with [CHECKLIST.md](CHECKLIST.md). Product scope lives in `docs/PRD.md`; this is the engineering queue.

Status: `todo` · `doing` · `done` · `needs decision` (product call first). Priority order within each section is top-down; the owner reorders.

## Now

| # | Task | Status | Done when |
| --- | --- | --- | --- |
| 1 | Finish seller hub (mobile screens) and verify listing-manage / hub / listing-pause (backend committed in `fab1297`) | doing | Hub screens registered in `screens/sell/hub`; migrations apply on a clean DB (`pnpm db:validate:empty`); manage and hub flows walked on a device. |
| 2 | Missed-payment rules: ₦1,000 kept + ₦5,000 fee to bid again + 3 misses in 90 days → 30-day pause | done | Built and tested; app, terms, help and landing copy match. |
| 3 | Round kobo conversions in `paystack.service.ts` (l.43, l.209) | done | All `* 100` wrapped in `Math.round`; wallet funding + order payment verified in Paystack sandbox. |
| 4 | Fix the 2 backend lint errors | done | `pnpm --filter @gadget-bidding/backend lint` exits 0. |
| 5 | Add a `type-check` script to `packages/mobile` | done | `pnpm -r type-check` covers mobile. |

## Next — from the 2026-11-28 reviews (see BUGS.md › Open)

| # | Task | Status | Done when |
| --- | --- | --- | --- |
| 20 | Social login: same 2-step challenge as password login; fail closed when Google/Apple client IDs are unset | done (2026-12-01, uncommitted: `assertCanSignIn` + `finishSignIn` shared by password and social sign-in; no client IDs → 503; Google `iss` checked; Apple key check fixed. 46 new jest tests. App not run on a device) | Social sign-in on a 2-step account asks for the code; missing client IDs refuse sign-in. |
| 21 | Failed-attempt limit on every 6-digit code | done (2026-12-01, uncommitted: `codeAttempts.ts` counts each guess on its `user_verifications` row before comparing (migration `20261201120000_verification_attempts`); sign-up (phone, email, seller, staff), password reset (+ stand-ins for unknown emails), 2-step challenge (email/SMS/app/backup), 2-step set-up (SMS/app), contact change, "Confirm it's you". Jest + 12 parallel guesses against Postgres (`src/scripts/code-attempts-e2e.ts`, and over HTTP on a throwaway backend): 5 counted, code dead) | 5 wrong codes delete the code; tested. |
| 22 | Re-authenticate for email/phone change, 2-step change, account delete | done (2026-12-01, uncommitted: `POST /auth/reauth` → `reauth_token` (password + 2-step code; Google/Apple accounts may use an emailed code), required by contact change, 2-step on/off/set-up, backup codes, member 2-step reset, account delete; old apps refused with "Update the app…". Mobile + admin use a "Confirm it's you" sheet/dialog. App not run on a device) | Each asks for the password (and code when 2-step is on). |
| 23 | Price-scaled deposit (incl. buy-now) and account linking | needs decision | Owner signs off the proposal doc. |
| 24 | Case window + clawback when refunding after payout (refund to the original method: done 2026-12-02) | needs decision | Refund after payout creates a SellerCharge; no wallet refunds for card payers. |
| 25 | Idempotency keys on money POSTs (withdraw, pay, fund, bid) | done (2026-11-30; socket `bid:place` not keyed: no client uses it) | A replayed request never charges or pays twice. Proven by 6 replay checks in the payment E2E harness (same key twice, different body → 422, simultaneous duplicates, stuck claim, expiry). |
| 26 | DB pool: one pool, acquire timeout, no `process.exit` on idle errors; stagger the admin overview queries | done (2026-11-30; local load test with a simulated DB round trip, not staging: #28) | No P2028 under the load test. Before: 146 P2028 at 300 clients / 20 ms round trip; after: 0 errors at the same load. |
| 27 | Stop requiring Redis until a second instance needs it | done (2026-11-30) | Backend starts and `/api/v1/health` is 200 with no Redis. Checked with `REDIS_URL` unset, pointing at a closed port, and real Redis dropping and coming back; Postgres down still 503. |
| 28 | Load test (k6) on staging: browsing, hot auction, mass ending, admin polling | todo | p95 targets in the performance review met. |

## Earlier — correctness risks

| # | Task | Status | Done when |
| --- | --- | --- | --- |
| 6 | Lock the auction row in `placeBid` (`SELECT … FOR UPDATE`) | done | Two concurrent bids at the same amount can't both succeed (scripted test). |
| 7 | Create the buy-now order inside the same transaction (or make it recoverable) | done | Forced failure after buy-now leaves no ended auction without an order. |
| 8 | Make hold releases atomic with `endAuction` | done | `releaseHold` accepts the caller's `tx`. |
| 9 | Socket auth checks `isActive`; socket `bid:place` respects the app-version gate | done | Suspended user's socket is refused; old app can't bid via socket. |
| 10 | Emit `order:updated` from order status changes (or remove the admin listener) | done | Admins receive `order:updated` on commit; queue counts refresh. (Orders list pages don't subscribe yet.) |
| 11 | First automated tests: wallet funding idempotency, placeBid rules, payout run | done (2026-12-01: merged in PR #6; first GitHub Actions run green in 1m42s. Backend jest: 111 unit tests (placeBid rules + lock order, kobo, webhook signature, idempotency hash, 6 pm schedule, payout references/blocks, fee bands). Payment E2E harness: 27 checks, 5 new for `runDuePayouts` incl. the live Paystack branch faked in-process, 1 for 3 misses → 30-day pause. CI: `.github/workflows/ci.yml`) | `pnpm test` runs real tests in CI. |

## Later — platform

| # | Task | Status | Done when |
| --- | --- | --- | --- |
| 12 | Settle Paystack transfer webhooks → enable `SELLER_PAYOUTS_LIVE` on staging | needs decision | A staging payout completes end to end without staff marking it. |
| 13 | Buyer wallet withdrawals (currently 503) | needs decision | Product rules agreed; flow built with 2-step. |
| 14 | Multi-instance readiness: Redis socket adapter, shared rate-limit store, single job runner | done (2026-12-02: Postgres advisory locks for the job runner and auto-bids; Socket.io Redis adapter + `user:<id>` rooms and the shared rate-limit store switch on only when `REDIS_URL` is set, which stays optional; `pnpm test:multi-instance` 16/16) | Two backend instances run without double jobs or lost socket events. |
| 15 | Expo SDK upgrade (54 → current) | needs decision | Separate branch; dev build + EAS build pass on both platforms. |
| 16 | Wire `expo-updates` (OTA) or remove it | needs decision | |
| 17 | Remove unused deps (`bull`, `crypto` placeholder) and dead `migrate:*` scripts | done | Install + build + type-check pass. |
| 18 | Refresh stale docs: `SETUP.md`, `README.md`, `docs/launch-checklist.md`; delete root `app.json`/`eas.json` stubs | doing (docs done; root stubs wait for owner's OK) | Docs match DECISIONS.md and ARCHITECTURE.md. |
| 19 | Confirm queue review targets (KYB 24 h, listings 24 h, hub 8 h, disputes 48 h) | needs decision | Product signs off or new values set. |

## Rules for adding tasks

- One user-visible outcome per row. If it needs "and", split it.
- Write "done when" as something checkable, not "works".
- Link the decision or bug it comes from.
