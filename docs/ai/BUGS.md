# Bugs ledger

Regressions, edge cases and AI mistakes — what broke, why, and the guard that now prevents it. Read the **Patterns** section before touching the same area; add a row whenever something bites.

## Open

| Found | Area | Issue | Notes |
| --- | --- | --- | --- |
| 2026-11-28 | **auth (high)** | Social login (`auth.service runSocialLoginTransaction`) skips 2-step and links by email; Google/Apple `aud` is only checked when `GOOGLE_CLIENT_IDS` / `APPLE_CLIENT_IDS` are set (not required by `env.ts`). | Auth files are being reworked in another session; fix there. Check prod env has both set. |
| 2026-11-28 | **auth (high)** | No failed-attempt limit on any 6-digit code (password reset, 2-step, OTP, sign-up, contact change). Only a per-IP limiter (6/15 min, in memory). | Count failures per verification row; delete after 5; cap per account. |
| 2026-11-28 | auth (medium) | Email/phone change, 2-step method change and account delete need only a session token (no password / current factor). | Re-authenticate; revoke other sessions after. |
| 2026-11-28 | auth (low) | Account enumeration (`/auth/resend-otp`, seller sign-up, register); SMS pumping (any international number); token role trusted over DB role; 24 h access-token default. | |
| 2026-11-28 | money (high) | Buy-now holds no deposit; a default with no next bidder leaves the gadget `sold`, so it can't be relisted. | Needs the deposit decision (proposal doc). |
| 2026-11-28 | money (high) | Refunds can happen after the seller is paid (no case window, no clawback); `decide`/`markReturnReceived` don't check payout. | Policy: case window + SellerCharge on refund-after-payout. |
| 2026-11-28 | money (medium) | `refundBuyer` always credits the wallet (even card payers); admin can set payout `paid` → `ready` after a wallet credit (double payout); no chargeback / `refund.failed` webhooks; admin force-cancel releases no holds; job creates the order outside `endAuction`'s transaction. | |
| 2026-11-28 | fraud | Nothing links accounts (card signature, device, phone) — shill bidding and throwaway griefing are cheap; `user_risk_flags` block nothing; no bid ceiling or funding velocity limit. | See proposal doc. |
| 2026-11-28 | network | No idempotency keys on POSTs (withdraw retry after timeout = second payout); no GET retry; uploads not resized except listing photos; no Cloudinary thumbnails; rate limits per IP hurt CGNAT users. | |
| 2026-11-28 | performance | Prisma pool = 10 with no acquire timeout and a second raw pool; `database.ts` exits the process on an idle-client error; admin overview fires ~22 queries at once; ~30 queries per bid; `endAuction` releases holds one by one; facets load every live auction; no response compression; anti-snipe extends from end time and emits no `auction:extended`. | Ranked list in the 2026-11-28 performance review. |
| 2026-11-28 | infra | Redis is required at startup but only pinged for health; `/api/v1/health` returns 503 when Redis is down. | Recommend: stop requiring it until a second instance needs it. |
| 2026-11-28 | admin web | No CSP on the admin site; tokens in localStorage. | |
| 2026-11-28 | testing | No unit tests yet (`pnpm test` is `jest --passWithNoTests`). Database-backed coverage lives in the payment E2E harness (`pnpm test:payments:e2e`, 10 checks). The 6 pm payout run (`runDuePayouts`) has no test yet. | Next candidates: `runDuePayouts`, auto-bids, hub refunds. |
| 2026-11-28 | mobile config | Root `app.json` / `eas.json` are stale stubs (different EAS projectId and package). Real ones are in `packages/mobile/`. | Waiting on the owner to confirm nothing builds from the root, then delete. |
| 2026-11-27 | payouts | Live seller payouts are off (`SELLER_PAYOUTS_LIVE=false`): Paystack transfer webhooks don't settle withdrawals yet. Buyer withdraw returns 503. | Known gap, not a regression. |
| 2026-11-28 | scaling (risk) | Single-instance assumptions: in-memory socket user map, auto-bid lock, payout `running` flag, in-memory rate limits, and the job interval would run on every instance. Don't scale the backend horizontally until fixed. | `order:updated` already works across instances (Postgres NOTIFY). |

## Fixed

| Date | Area | What went wrong | Root cause | Guard now |
| --- | --- | --- | --- | --- |
| 2026-11-28 | payments | Two charges for one order (double tap, card + transfer, wallet + card) both succeeded; the second was kept, never refunded. A charge landing after the order moved to the next bidder was silently dropped (webhook ignored non-pending refs). | No order lock; webhook only matched `pending`. | `lockOrderRow` on every settle path, conditional settle, `handleOrphanCharge` refunds + alerts; webhook handles any status and alerts on unknown refs. E2E tests. |
| 2026-11-28 | holds | ₦1,000 wallet, bids fired at several auctions at once → several holds; a later expiry then failed forever on the balance CHECK. | No wallet lock in `placeBid`. | Wallet `FOR UPDATE` after the auction lock; expiry keeps `min(hold, balance)`. E2E test. |
| 2026-11-28 | missed payment | Two overlapping expiry runs could keep the ₦1,000 twice, record two misses and pass the offer past bidder 2. | Unlocked check-then-act; job ticks could overlap. | Order lock + buyer-matched claim, unique `COMMITMENT-<hold>` ledger reference, job tick guard. E2E test. |
| 2026-11-28 | security | Public `GET /gadgets?status=pending|rejected` listed in-review/rejected items with unreviewed photos, notes and rejection reasons. | Status passed straight through; raw `g.*`. | Public statuses only; those fields stripped for non-owners. |
| 2026-11-28 | security | Paused/unverified sellers could create or relist auctions via `/auctions`. | Missing `requireSellerKyb`. | Added on both routes. |
| 2026-11-28 | security | Case evidence accepted any URL (phishing links opened by sellers/staff). | No validation. | Only `/uploads/…` or our Cloudinary account. |
| 2026-11-28 | security | `/wallet/resolve-account` allowed ~2,000 bank-name lookups / 15 min. | Global limiter skipped `/wallet` GETs. | Dedicated 30 / 15 min limiter. |
| 2026-11-28 | realtime | Live connection dropped and retried in a tight loop on phones. | Fixed 1 s retry with a stale token; every screen could replace the socket; rooms lost on reconnect; 5-attempt cap; server reported every failure as "Invalid token". | One socket, token fetched per (re)connect, backoff, rooms re-joined, foreground reconnect, polling fallback, distinct handshake errors, 20 s ping timeout, socket closed on sign-out. |
| 2026-11-28 | offline | App could stay on "You're offline" when Redis was down or under shared-IP rate limits. | Pinged `/api/v1/health` (503 without Redis) every 5 s with a 4 s timeout. | Pings `/healthz`, any reply = online, 10 s timeout, backoff 5 s → 30 s. |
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
8. **Don't `setValue` an `Animated.Value` that a native-driver animation has used.** On iOS (Fabric) React's transform is then ignored for that view and `setValue` only marks the native node dirty, so nothing redraws until another animation runs. Use `Animated.timing(v, { toValue, duration: 0, useNativeDriver: true })`. Seen: the tab bar pill stayed at the old spot after folding an iPhone Duo (`GlassTabBar`).
