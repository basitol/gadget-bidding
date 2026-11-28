# Bugs ledger

Regressions, edge cases and AI mistakes — what broke, why, and the guard that now prevents it. Read the **Patterns** section before touching the same area; add a row whenever something bites.

## Open

| Found | Area | Issue | Notes |
| --- | --- | --- | --- |
| 2026-11-28 | testing | No unit tests yet (`pnpm test` is `jest --passWithNoTests`). Database-backed coverage lives in the payment E2E harness (`pnpm test:payments:e2e`, 10 checks). The 6 pm payout run (`runDuePayouts`) has no test yet. | Next candidates: `runDuePayouts`, auto-bids, hub refunds. |
| 2026-11-28 | mobile config | Root `app.json` / `eas.json` are stale stubs (different EAS projectId and package). Real ones are in `packages/mobile/`. | Waiting on the owner to confirm nothing builds from the root, then delete. |
| 2026-11-27 | payouts | Live seller payouts are off (`SELLER_PAYOUTS_LIVE=false`): Paystack transfer webhooks don't settle withdrawals yet. Buyer withdraw returns 503. | Known gap, not a regression. |
| 2026-11-28 | missed payment | Spec vs code: an older decision says "3 misses in 365 days"; code (`MISSED_PAYMENT_LOOKBACK_DAYS = 90`) and the app's Help/Terms copy say 90 days. A comment in `expirePendingOrders` still says "in a year". | Owner to confirm 90; then fix the comment. |
| 2026-11-28 | scaling (risk) | Single-instance assumptions: in-memory socket user map, auto-bid lock, payout `running` flag, in-memory rate limits, and the job interval would run on every instance. Don't scale the backend horizontally until fixed. | `order:updated` already works across instances (Postgres NOTIFY). |

## Fixed

| Date | Area | What went wrong | Root cause | Guard now |
| --- | --- | --- | --- | --- |
| 2026-11-28 | bidding | Two simultaneous equal bids could both succeed (two "winning" bids). Confirmed by test: without a lock, both went through. | No row lock; both transactions read the same current price. | `lockAuction()` (`SELECT … FOR UPDATE`) in `placeBid`, `buyNow`, `endAuction`; E2E test "Simultaneous equal bids". |
| 2026-11-28 | auction end | The end job could close an auction a last-second bid had just extended. | `endAuction` didn't re-check `end_time`. | Lock + `AuctionNotDueError` (job skips it until the new end). |
| 2026-11-28 | buy-now | Order created outside the buy-now transaction; a failure left an ended auction with no order. | Two separate transactions. | `buyNow(…, afterBid)` creates the order via `createOrderFromAuctionInTx` in the same transaction; E2E test. |
| 2026-11-28 | holds | Losers' hold releases ran in separate transactions inside `endAuction` (a rollback left holds released). | `releaseHold` always opened its own transaction. | `releaseHold(bidId, tx)`; E2E test. |
| 2026-11-28 | payments | Two Paystack calls sent `amount * 100` unrounded (non-integer kobo for amounts like 1234.56). | Missing `Math.round`. | All naira→kobo conversions rounded. |
| 2026-11-28 | sockets | Suspended accounts could keep connecting; socket `bid:place` skipped the app-version gate; `placeBid` didn't check `isActive`. | Socket auth only verified the JWT. | Handshake checks `isActive`; socket bids call `checkAppVersion`; `placeBid` refuses inactive accounts. |
| 2026-11-28 | admin live updates | Admin listened for `order:updated`, which was never emitted. | No emitter. | Trigger `orders_notify_update` → `pg_notify` on commit → `services/socket/orderUpdates.ts` LISTEN → `admins` room. |
| 2026-11-28 | tooling | Backend lint had 2 errors; mobile was skipped by `pnpm -r type-check`; `migrate:*` scripts pointed at missing files; `bull` and `crypto` were unused deps. | Drift. | Lint clean; mobile `type-check` script; dead scripts and deps removed. |
| 2026-11-28 | tests | Payment E2E harness asserted the old rules (payout on admin "delivered"; suspend + ₦5,000 penalty on missed payment) and failed. | Policy changed, harness didn't. | Harness updated to current rules. |
| 2026-11-28 | docs | `SETUP.md`, `README.md`, `docs/launch-checklist.md` described the old schema setup, stack and missed-payment rules. | Drift. | Rewritten to match the code. |
| 2026-11-28 | seller stats | Store card said 7 sales, Insights said 4. | Refunded orders counted as sales. | One "sale" rule (delivered + paid + not refunded) shared by all counts. |
| 2026-11-28 | mobile docs viewer | PDF showed a black frame and took ~20 s to load on iOS. | WKWebView PDF rendering. | One-page PDFs render as Cloudinary page-1 JPG. |
| 2026-11-28 | mobile layout | Footers and chat composers hidden behind the keyboard. | Bare `KeyboardAvoidingView` inside `GlassScreen` under-measured by ~60 pt. | `GlassKeyboardView`. |
| 2026-11-28 | admin | Tab indicator broke under StrictMode; Users page flashed a skeleton on every tab switch. | rAF animation; separate route wrappers remounted the page. | Web Animations API (FLIP); shared `PeopleEntry` route element. |
| 2026-11-28 | mobile | Dev builds made before `expo-camera` was added crashed on import. | Top-level import of a missing native module. | `requireOptionalNativeModule('ExpoCamera')` guard. |
| 2026-11-27 | payouts | Payout cutoff picked wrong orders. | Prisma `updated_at` read through a Lagos-TZ session vs UTC wall-clock columns. | Compare in SQL: `(cutoff::timestamptz)::timestamp`. |
| 2026-11-27 | privacy | Sellers' real names reached buyers (order actions, public auction/gadget payloads, `GET /bids/:id`). | No masking on those paths. | `maskSellerForBuyer` / `maskBuyerForSeller` / `forViewer`; bidder labels. |
| 2026-11-27 | missed payment | First missed payment suspended the account; the reassigned order expired immediately. | Old policy; reassignment kept the original payment clock. | 3-strikes pause; second-chance offer gets its own clock. |
| 2026-11-27 | escrow | Admin marking "delivered" released seller payout at once. | No buyer confirm window. | 48 h confirm + `autoConfirmDeliveries` (skips open cases). |
| 2026-11-27 | escrow | Auto-confirm could pay the seller while the buyer was returning the item for a refund. | No hold for refund-decided cases. | `refund_pending` blocks confirm, auto-confirm and payout. |
| 2026-11-27 | payments | ₦50 "add card" check would have been credited as wallet funding. | Webhook treated every charge as funding. | Webhook branches on `metadata.purpose 'card_verification'` first. |
| 2026-11-27 | cases | 60 s video limit could be bypassed. | Duration was trusted from the client. | Server reads MP4/MOV `mvhd` header. |
| 2026-11-27 | relisting | Unsold gadgets could never be auctioned again. | `auctions.gadget_id` was unique. | Partial unique index: one open run per gadget. |
| 2026-11-27 | support | Migration backfilled every support thread as a seller thread. | Buyer threads already existed. | `owner_role` backfilled from `users.role`. |
| 2026-11-27 | iOS build | `pod install` and EAS prebuild failed; partial builds crashed with React.framework missing. | Config plugin wrote a `//` marker into the Ruby Podfile. | Plugin uses `#` outside Swift and cleans up legacy markers. Never hand-fix `ios/`. |
| 2026-11-27 | Expo Go | App crashed at launch in Expo Go. | Top-level `@react-native-google-signin` import (native-only). | Lazy require when not in Expo Go. |
| 2026-11-27 | **AI mistake** | Claimed the App Store Expo Go was stuck on SDK 54. | Trusted an outdated web result. It was SDK 58 on device. | Verify version claims on the real device / official changelog. |
| pre-2026-11 | admin deploy | Refreshing a client route (e.g. `/orders`) on Vercel returned 404. | SPA routes not rewritten. | `packages/admin-dashboard/vercel.json` rewrite. |
| pre-2026-11 | backend build | Build broke on Prisma runtime imports / generated client path. | Missing `@prisma/client-runtime-utils`; generated client path moved. | Direct dependency; `build` copies `src/generated` to `dist/generated`. |

## Patterns (read these first)

1. **Timezones.** DB columns are UTC wall-clock `TIMESTAMP` while the DB session TZ is `Africa/Lagos`, and a trigger stamps `updated_at` with session-local `NOW()`. Do date maths column-to-column in SQL, or cast explicitly. Lagos is fixed UTC+1 (no DST) — use the offset, not `Intl` timezones (Hermes gaps).
2. **Native imports crash old builds.** Any module with native code must be lazily required behind a capability check.
3. **Generated folders are not source.** `ios/`, `android/`, `src/generated`, `packages/shared/dist` — fix the generator/plugin/source instead.
4. **Money paths must survive replay.** Paystack retries webhooks; staff double-click; jobs catch up after downtime. Every credit/debit/payout needs a transaction + idempotency key or conditional update.
5. **CHECK constraints beat Prisma types.** Statuses and verification types are constrained in SQL; a value Prisma accepts can still fail at insert.
6. **Privacy leaks hide in `include: { gadget: true }` and sockets.** Check every new payload path for seller names, buyer details and device identifiers.
7. **Verify external facts** (SDK versions, provider limits like Paystack test mode's 3 bank resolves/day) before building on them.
