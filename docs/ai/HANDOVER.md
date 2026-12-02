# Handover

Living state of the work. **Read at the start of every session; update before you stop.** Keep it short — replace stale lines, don't append a diary. Long-term reasoning goes in [DECISIONS.md](DECISIONS.md); cross-session detail is also in Context Engine memory (`session_recall("<topic>")`).

_Last updated: 2026-12-02 (launch)_

## Launch status (2026-12-02, owner: "go live and fix all the bugs")

- **Live database is Supabase free** (project `gadget-bidding-db`, session pooler `aws-1-us-west-2.pooler.supabase.com:5432`, Postgres 17). Render `DATABASE_URL` = that URI + `?sslmode=require&uselibpqcompat=true` (without it node-pg connects unencrypted; plain `sslmode=require` fails on Supabase's own CA). All 57 migrations applied; live health ok; the live LISTEN connection is on Supabase. Local copy of the URI: `SUPABASE_DATABASE_URL` in `packages/backend/.env`. Neon (Oregon) kept a week as fallback, then delete. Why: Neon free ≈100 CU-h/month, an always-awake backend needs ≈186.
- **First admin:** set up by the owner (2026-12-02). A second admin is still needed: cancelling, pausing or ending an auction that has bids needs a second admin to approve.
- **PR #13** (`feat/buyer-app-revamp` → `main`): everything since PR #12: money safety, chargebacks, card refunds, case window + clawback, buyer withdrawals, admin auction actions, bidding speed/network/fraud, sign-in hardening + admin cookie sessions, store staff alerts/activity, hub storage, review targets, UI fixes, keep-awake Action, first-admin script, go-live runbook. Checks on the merge: type-check all 5, backend lint, jest 717, payment harness 44 checks, admin build.
- **Walked on the iPhone 17 Pro simulator (2026-12-02, local backend):** seller sales counts, staff activity, 2-step + link Google/Apple (up to "Confirm it's you"), payout change (name check, password, code step; not saved), failed-check timeline, collect screen storage copy, buyer withdraw gate + withdrawal account name check. Fixed on the walk: "Dropped at hub · Not yet" after a failed check, a refunded order showing the seller's payout figure, "1 BIDS", Store row "no backup codes left" before any were made, Payment methods showing balance instead of available. Since then: buyers have Buy now (card under the price → `BuyNow` confirm screen → Checkout; the server refuses once bids reach the price or after the end time; orders carry `bought_now` so checkout says "Buy-now price" and "goes back to the seller"). Walked on the simulator, incl. the same-phone refusal.
- **Merging #13:** nothing blocks it. Render `FRONTEND_URL` is already `https://admin.gadgetsbidding.com` (checked 2026-12-02: the live API answers that origin with credentials). Keep-awake starts once it's on `main`.
- **Owner steps left:** `docs/go-live.md` (Paystack live keys + refund/dispute webhooks, email sender, app store builds, live smoke test). `SELLER_PAYOUTS_LIVE` stays off until a live transfer is tested (owner sets it).
- Open items: `docs/ai/BUGS.md` › Open (no dispose action after 30 days, fraud bid ceiling, a few copy leftovers, lost-chargeback outcomes are automatic now).

- **Google Play listing (2026-12-02):** content rating, target audience (18+ only) and Data safety answered with the owner. New website page `packages/web/src/pages/delete-account/index.astro` (`https://www.gadgetsbidding.com/delete-account/`, the Play "Delete account URL"): in-app steps, email route, what must finish first, what is deleted/kept (matches `authService.deleteAccount`). Linked from the privacy page, site footer, sitemap and llms.txt. Goes live when the web deploy picks it up. Gap in BUGS › Open: sellers can't delete in the app; no admin delete for emailed requests.

## Where things are

- **Branch:** `feat/buyer-app-revamp`. Pushed to `origin`: `c4d4e52` (admin roles, missed-payment fee, money/realtime fixes — one commit), then the landing responsive commit `cd95b42`; both merged into `main` (PRs basitol/gadget-bidding#2 and basitol/gadget-bidding#3). Other local branches: `feat/admin-dashboard-match-login`, `claude/keen-matsumoto-0998eb` (its useful commit was cherry-picked; treat as stale).
- **2026-11-30:** #25 idempotency keys, #26 one DB pool, #27 Redis optional and Render's health check on `/api/v1/health` are committed on `feat/buyer-app-revamp` and go to `main` in one PR (after #4). Local `main` is behind `origin/main`; pull before branching. `.claude/launch.json` has a `metro` entry so Metro can be started from the app.
- **Tests + CI (2026-11-30, ROADMAP #11, merged to `main` in PR #6, 2026-12-01):** backend jest (111 unit tests, `pnpm --filter @gadget-bidding/backend test`), payment E2E harness 27/27 (5 new `runDuePayouts` checks incl. the live Paystack branch faked, 1 for 3 misses → pause), `.github/workflows/ci.yml` green on its first GitHub run (1m42s, 111 tests + harness). The check is required on `main` (branch protection, 2026-12-01). See CHECKLIST §1, DECISIONS › Platform.
- **iPhone Duo (2026-11-29, in `HEAD`):** screens pad the left/right safe-area insets (status bar sits down the right edge), and the tab-bar pill is placed with a 0-duration native animation. Checked closed, half-open and open. See DECISIONS › Mobile and BUGS › Patterns #8.
- **Checks (2026-11-28, with the fixes):** `pnpm -r type-check` passes for all 5 packages; backend lint clean; payment E2E harness 15/15 on a throwaway DB; socket auth + `order:updated` checked with a real socket client. Local dev DB has every migration applied through `20261130100000_idempotency_keys`. Not checked: the app on a device (fee screen, reconnect behaviour).

## Just finished: card refunds, lost chargebacks, admin Cancel after bids (2026-12-02, owner's picks)

- Card/bank payers are refunded to the card on admin cancel/"mark refunded" and seller cancel (`buyerRefund.service.startOrderCardRefund`).
- A decided chargeback is settled by what we can prove (`paystackDisputes.service.settleDecided`); lost after a confirmed delivery suspends the buyer (`people.service.suspendForChargeback`, reason `chargeback`).
- Admin Cancel with bids: `services/admin/auctionCancel.service.ts` + routes `POST /admin/auctions/:id/cancel {reason, note, seller_fault}`, `/cancel-request/approve`, `/cancel-request/decline`; admin `live-auctions/CancelAuctionSheet.tsx` and a waiting banner on the auction page. `auctionService.cancelAuction` now locks and releases holds. Seller strike = 7-day pause (`pauseSellerForCancel`).
- **New migrations `20261204100000_auction_cancel_requests` and `20261208100000_auction_admin_actions`: apply to Neon before deploying** (applied locally and on the E2E DB). Pause / Resume / Add 1 hour / End now now work on the admin auction page too.
- Checked: all packages type-check, backend lint, jest 510/510, payment harness 30/30 (new: card refund refused then once; chargeback lost both ways; cancel with bids needs a second admin, releases holds, blocks late bids, applies the strike). Admin page walked locally: sheet, "Sent for approval", waiting banner with Withdraw, then (approved by a second local admin through the service) the "Cancelled by our team" record. The approve button itself wasn't clicked in a browser (needs a second admin signed in).
- Local test data: auction "Cancel test · Galaxy S24" (cancelled); the QA seller's strike was lifted again (restore, "mistake").

## Just finished: money and admin security fixes (2026-12-02, owner: "fix them")

- Paid-out orders can't be moved back in admin (`adminUpdateOrder`), so the 6 pm run can't pay one twice.
- Paystack `refund.*` and `charge.dispute.*` webhooks: `services/payment/paystackDisputes.service.ts` records them on the payment row and alerts admins; an open chargeback holds an unpaid payout and blocks its release (by hand, by closing a case; Payouts › Held says why). Nothing moves money. To configure on Paystack: nothing (same webhook URL), but check the dashboard sends refund and dispute events.
- The auction job makes the winner's order inside `endAuction`'s transaction (`onWinner`).
- Admin CSP in `packages/admin-dashboard/vercel.json`. Only checked on the sign-in page of a local build (API calls, toast styles, fonts); signed-in pages, image previews and the email preview frames weren't walked. If Vercel previews use another API host, add it to `connect-src`.
- Checked: backend type-check + lint, jest 510/510 (6 new), payment harness 28/28 on `gadget_bidding_payment_e2e` (new: paid-out stays paid; failed order step leaves the auction live; chargeback hold/release and failed refund through the signed webhook).
- Still open, needing the owner: refunds to card for card payers (#24), what happens when a chargeback is lost, admin force-cancel with bids.

## Just finished: Wallet screen in the glass design (2026-12-02, branch `claude/priceless-swirles-1423fb`, on top of `feat/buyer-app-revamp`)

- `screens/wallet/WalletScreen.tsx` rebuilt to DESIGN_GUIDE (route `Wallet`, buyer and seller stacks): stat card "Available to bid" (balance − held, held line), Add money (primary) + Withdraw (secondary), Transactions card (icon tile, label, "Today · 3:25 pm", ±₦ in Ink, chip only for pending/failed, "Show more"). Add money sheet: ₦ field with commas, inline "Add at least ₦100.", amount presets, "Continue to Paystack"; Paystack in a glass full-screen modal (one, not two). Withdraw sheet: gate rows (Done chip) + the same buttons/routes as before; ready state unchanged (min from `/me/withdrawal-account`, closed/paused note disables Send). Behaviour unchanged: same services (`postOnce` on fund and withdraw), verify retries, seller path (`PayoutAccount`/`TwoStepSetup`).
- Fixed on the way: Paystack never opened from the sheet on iOS (`BottomSheet` gained `onClosed`; BUGS › Patterns #14); store showed held 0 when all money was held; store never paged past 20 transactions (`totalPages`).
- Checked: mobile `tsc --noEmit`. Walked on iPhone 17 Pro against the local backend (:3000) from this worktree's Metro (8082): QA buyer funded (₦3,067,000, ₦1,000 held, 25 rows, Show more), withdraw gate (no bank account, 2-step off) → Add bank account opens `WithdrawalAccount`, Add money validation → Paystack test checkout ₦5,000 (closed, not paid). Empty state with throwaway local buyer `qa-wallet-empty@gadgetbid.test` (`+999000000301`, local DB only; password kept only in that session's scratchpad). Not walked: the ready-to-send withdraw state (needs a bank account + 2-step on) and the seller path. Simulator left on main's Metro (8081), QA buyer signed in. Screenshots: side-session notes `wallet-revamp/`.
- Worktree tip: a worktree has no `packages/mobile/.env`, so the app red-boxes on Google sign-in config; symlink the main checkout's file for the walk and remove it after.

## Just finished: store staff run the store, not its money (2026-12-02, committed)

- Owner's rule: staff list and do every store action except money. Staff already had their own sign-in (owner adds them by email → emailed code → password), so no new sign-in was needed.
- Backend: `services/seller/staffPermissions.ts` maps every staff request: `store` (runs as the owner's seller account, `req.staff` = who), `self`, `owner` (403 `OWNER_ONLY`) or refused (`NOT_FOR_STAFF`, also anything unmapped). Applied in `authenticate`/`optionalAuth` (`auth.middleware.ts`), replacing `STAFF_PATHS`. Staff changes are audited as `store_staff_action` under the staff account; removed staff get 401 `NOT_ON_TEAM`. Payout alerts are hidden from staff (feed, unread count, "Read all"); Store overview drops the payout account for staff. Invite email copy updated. No migration.
- App: role `staff` now gets `SellerNavigator` (no Payouts tab, no payout card on Home); Store tab greys Payout account, Store staff, Sales insights, Business documents, Notifications and Close the store ("Only the store owner can do this", `MenuRow disabled`), adds "Your hub pass" (old staff home). Case: no "Accept the return and refund" for staff; order: no "See payout". `StaffNavigator.tsx` deleted. Owner's Store staff screen and Help copy say what staff can and can't do.
- Checked: backend jest 494 (144 new: `staffPermissions.test.ts`, `api/middlewares/staffAuth.test.ts`), backend lint + type-check, mobile type-check. HTTP walk on a throwaway backend (port 3100, SMS/email blanked): QA seller invited `qa-staff4@example.com` (password = `QA_STAFF1_PASSWORD`), staff joined with the emailed code, logged in, relisted / edited / ended a QA listing as the store (audited under the staff name), 12 owner-only calls refused with 403, bids refused, owner still sees payouts.
- Simulator walk (iPhone 17 Pro, main checkout's backend on :3000 + Metro): owner (QA seller) sees Ngozi "Signed in" on Store staff with the new copy, payout card and 5 tabs unchanged. Staff `qa-staff4@example.com` (password = `QA_STAFF1_PASSWORD`, store QA Gadgets Ltd): 4 tabs, no payout card, owner-only Store rows greyed with a lock (tapping does nothing), Your hub pass (code + on the way), the listing wizard opens, relisted then ended QA Manage A, an order opens without "See payout", Store details saved (the QA store's "About your shop" now has a test sentence), notifications show All/Sales/Listings only. The app made no owner-only call (no `store_staff_refused` rows during the walk). Owner removing the staff member signed the app out at once; Ngozi was re-invited and rejoined afterwards.
- Follow-ups in BUGS › Open (no live updates/pushes for staff; owner can't see staff activity in the app).

## Just finished: sellers manage 2-step after it's on (2026-12-02, branch `claude/happy-shaw-fc710d` on top of `claude/zealous-driscoll-0ecd66` `6e4e9f1`)

- Backend: `POST /auth/2fa/backup-codes { reauth_token }` → `{ codes }` (`twoFactor.service.newBackupCodes`): authenticator 2-step only (email/SMS/off refused first), "Confirm it's you", old set replaced (`makeBackupCodes`), audited `backup_codes_made` like the admin route. `GET /auth/2fa` adds `backup_codes_left` / `backup_codes_total` (0 unless authenticator).
- Mobile: Store › Account › **2-step sign-in** row ("On · authenticator app", "On · only 1 backup code left", "Off · needed before your first payout") → `TwoStepScreen` (route `TwoStep`): method + On/Off chip, "Backup codes 7 of 8 left", amber note at 2 or fewer, Manage › "Move to a new phone" (re-runs `TwoStepSetupScreen`; its step 1 now says "Set up on your new phone" when 2-step is already on) and "Make new backup codes" (Confirm it's you → codes once → tick → Done). The step-4 UI is now shared: `screens/sell/BackupCodesPanel.tsx` (`BackupCodesPanel` + `useKeepCodesGuard`). Email/SMS accounts get "Switch to an authenticator app"; off → footer "Turn on 2-step sign-in".
- Checked: backend `pnpm type-check`, eslint on changed files, jest 359/359 (9 new in `authCodes.test.ts` › new backup codes for an app user); mobile `tsc --noEmit`. Walked on iPhone 17 Pro against this branch's backend (local DB) with throwaway local seller `qa-2step-manage@gadgetbid.test` (`+999000000197`; password and key kept only in this session's scratchpad): seller log-in with a backup code → Store row → 2-step screen → Make new backup codes (password + another backup code) → 8 codes, Copy all (8 lines), leave guard, tick, Done → 8 of 8; DB: first set gone, one `backup_codes_made` audit row → Move to a new phone (password + new-set code) → new key → app code → third set → 8 of 8; 7 marked used → amber note and Store subtitle. Seller logged out, simulator back on main's Metro (8081).
- Open: admin "Reset 2-step" for sellers — asked the owner, not built (BUGS › Open). Both 2-step branches are merged into `feat/buyer-app-revamp` (backup codes cleared on move to email included).
- Worktree tip: a fresh `pnpm install` in a worktree under `.claude/worktrees/` can leave watchman blind to the new `node_modules` (Metro: `Unable to resolve "@ide/backoff"`); `watchman debug-recrawl <repo root>` fixes it.

## Earlier: seller backup codes in the app (2026-12-02, branch `claude/zealous-driscoll-0ecd66` on top of `feat/buyer-app-revamp` `47419e8`)

- `TwoStepSetupScreen`: authenticator confirms send `backup_codes: true`; new step 4 "Save your backup codes" (8 codes in a glass card, Copy all codes, "Keep them somewhere other than this phone" note, tick "I've saved these somewhere safe" before Continue), then "2-step sign-in is on" (step 5).
- Methods (owner, "App + email code"): Authenticator app (Recommended) or Email code (`PUT /auth/2fa` after "Confirm it's you", 2 steps, no backup codes). SMS hidden. Backend `setTwoFactor` now clears backup codes when the method changes or 2-step goes off (jest 351/351). Back or swipe on step 4 asks "Leave without saving your codes?" (`usePreventRemove`). `authService.confirmTwoFactor` now returns `{ user, backupCodes }` and strips the codes from the saved user; an older server without codes skips step 4.
- Log in's code sheet and `ConfirmItsYou` offer "Use a backup code" / "Use the app instead" for authenticator accounts (`BackupCodeField` + `isBackupCode` in `GlassAuthKit`); the code is sent as its 10 letters and digits.
- Checked: mobile and backend type-check, backend lint, jest 351/351. Walked on the iPhone 17 Pro simulator against the local backend with a throwaway local seller `qa-2step-seller@gadgetbid.test` (`+999000000199`; password not kept anywhere):
  - app path: set-up → codes → Copy all (8 lines) → guard on swipe and header back → tick → done; sign-in with a wrong backup code → plain error; sign-in with a backup code typed in capitals with spaces; "Confirm it's you" with a backup code.
  - email path: app → email via "Confirm it's you" with a backup code → done screen; the sign-in sheet for the email account shows the emailed-code copy and no backup link.
  - The seller is now on email 2-step. Its 5 old app codes are still in the local DB, because the running backend was main's code without the clean-up fix.
  - Mobile has no ESLint config. The "Leave without saving" body was shortened after the walk (string only).
- Simulator: signed in as the throwaway seller, pointed back at main's Metro on 8081 (the QA seller was logged out).

## Just finished: test database on Neon (2026-12-02, owner's call)

- `api.gadgetsbidding.com` (Render, Oregon, free instance) now uses Neon free project `gadgets-bidding-oregon` (`patient-fog-51721101`, branch `main`, `aws-us-west-2`) via the **direct** URL. Checked 2026-12-02: live health ok; the live backend holds its `LISTEN order_updated` connection on Neon. The old Render free database is no longer used (expires on its own).
- QA accounts seeded on Neon 2026-12-02: `QA_ADMIN_*` (Super admin, 2-step off), `QA_SELLER_*` (approved seller application + KYB), `QA_BUYER_*` (default Lagos address); same emails/passwords as `packages/backend/.env`. Phones `+999000000101..103` (unassigned code: no SMS can reach a real person). Wallets 0. No listings yet. Signed in and opened their pages on a local copy of `main` pointed at Neon (3/3).
- `src/scripts/seed-staging.ts` fixed 2026-12-02 (uncommitted): no default passwords (required from env, published ones refused), `+999` phones and test emails only, nothing secret printed, admin gets Super admin, seller an approved application. `STAGING_SEED_OWN_INBOX=you@gmail.com` makes the accounts `you+admin@…`/`+seller`/`+buyer` so emailed codes can be tested (any other real address refused). See `docs/testing-readiness.md` §2.
- Repo side (uncommitted, local tooling only): `neon.ts`, `.neon` (gitignored), `.claude/skills/neon-postgres/`, `skills-lock.json`, root `package.json`/`pnpm-lock.yaml` (`@neon/config`, `@neon/env`). Keep them out of app commits. Root `.env` holds the Neon URLs.
- New migrations must be applied to Neon by hand (`DATABASE_URL=<direct url> pnpm exec prisma migrate deploy`): Render's pre-deploy command is a paid-instance feature, so don't count on it running on the free instance.

## In progress (another session)

Seller hub screens on mobile (`screens/sell/hub/*`, `services/sellerHub.service.ts`, admin `lib/hubApi.ts`, `BackofficePage`). Backend hub routes are wired. Check `git status` before editing these files.

## Just finished: 5 guesses per code (uncommitted, 2026-12-01, ROADMAP #21)

- Migration `20261201120000_verification_attempts` (`user_verifications.attempts`, applied to the local dev DB and the E2E DB). `services/auth/codeAttempts.ts` counts each guess in one `UPDATE … WHERE attempts < 5 RETURNING` before a constant-time compare; 5th wrong kills the code. Wired into `verifyOTP`, `verifyEmailSignup` (buyer/seller/staff), password reset (+ stand-in rows for unknown emails), `completeTwoFactorLogin` (email/SMS/app/backup on the challenge: "Sign in again"), `confirmTwoFactorSetup` (SMS row; app via a `two_factor_app_setup` row), `finishContactChange`, `/auth/reauth`. Resend resets the count; legacy `resend-otp` deletes older codes. Mobile Log in closes its code sheet on "Too many wrong codes".
- Checked: jest 220 (63 new in `services/auth/authCodes.test.ts`); Postgres proof `src/scripts/code-attempts-e2e.ts` 9/9 (3 added on review: `verify-otp` now refuses a reset code and still verifies a sign-up code; 20 claims at once → 5; 12 wrong at once on a reset and an app challenge → 5 counted, right code refused); same over HTTP on a throwaway backend (port 3100, E2E DB, keys blank). Open follow-ups in BUGS › Open (no per-account cap across new codes).

## Just finished: "Confirm it's you" before sensitive changes (uncommitted, 2026-12-01, ROADMAP #22)

- Backend: `services/auth/reauth.service.ts`, `GET|POST /auth/reauth` → 5-min `reauth_token` bound to user + session; required by `POST /me/contact/start`, `PUT /auth/2fa`, `POST /auth/2fa/setup`, `DELETE /me/account`, `POST /admin/me/backup-codes`, `POST /admin/team/:id/reset-two-step`. Google/Apple-linked accounts may use an emailed code instead of the password. `POST /auth/2fa/confirm {backup_codes: true}` returns the first backup codes. Old apps → 400 "Update the app to change this." / "…to delete your account." (admin: "Reload the page…").
- Mobile: `components/auth/ConfirmItsYou.tsx` (`useConfirmItsYou`: BottomSheet + PasswordField + CodeBoxes + AuthButton, same as Log in's code sheet) used by Personal details and Privacy › Delete my account, Password & security (2-step toggle), Change email or phone, seller 2-step set-up. Admin: `useConfirmItsYou` dialog in `pages/settings/shared.tsx` before set-up / move / new backup codes (My account) and member 2-step reset; invite page confirms with the password just chosen.
- Checked: jest (each endpoint: old app, wrong password, password without code, password + code, other session/expired; social-only path), runtime on the throwaway backend (old-app refusals, wrong password, token flows, DELETE with JSON body, 5 wrong reauth codes), `pnpm -r type-check`, backend lint, payment E2E 27/27, migrations on a clean DB. Not checked: the app on a device or simulator, the admin pages in a browser.

## Just finished: admin redesign from the owner's designs (2026-12-02, uncommitted, combined from 3 parallel builds)

- **Listing review** (`/gadgets`, `/gadgets/:id`): queue tabs Waiting/Live/Changes requested/Rejected, seller-says-vs-checks, reviewer checklist (Approve needs all 5), reason chips, review history (`listing_reviews`). "Reject listing" is now FINAL (`gadgets.rejection_final`; seller can't resend) — owner to confirm. "Similar sold for" = our paid sales of the same model/storage, 180 days.
- **Live auctions** (`/auctions`, `/auctions/:id`): board, bid feed, bid history with bidder identity (admins only), fair-bidding checks. Pause / Add 1 hour / End now disabled ("Needs a decision"); Cancel only before the first bid (`cancelAuction` lacks `lockAuction`).
- **Inspection hub / Hub & riders** (`/backoffice`, `/backoffice/stock`, `/backoffice/riders`, `/backoffice/orders/:id`): counter check-in/out with ID ticks and shelf, hub stock, riders and delivery/pickup jobs (`riders`, `rider_jobs`, `hub_handovers`, `orders.hub_shelf`), order page with the 7-point check. No storage fees, disposal, rider pay or counter photo.
- **Disputes** (`/disputes`, `/disputes/:id`): Open/Waiting on seller/Resolved, case page with owner (take case), team messages to buyer/seller/both (`dispute_messages.audience`), timeline, decisions mapped to existing case actions. Part refund disabled.
- **Payouts & escrow** (`/payouts`, `/payouts/:id`, `/payout-runs`, `/refunds`, `/refunds/:key`, `/escrow-ledger`, `/reconciliation`, `/payment-settings`): read-only views on existing data; Held shows the real reason; "Pay now" = existing mark-paid; no new transfer path, payout run untouched. Pay all due / approve run / send again / part refund / close day / settings changes disabled.
- Migrations to apply to Neon before deploy: `20261202130000_device_models_late_2026`, `20261203100000_listing_review_decisions`, `20261203110000_hub_desk_riders_case_desk`.
- Seller app not updated yet for: change-reason chips (`gadgets.change_reasons`), final "Turned down" state (`rejection_final`), notification kind `turned_down`.
- Checked combined: type-check all packages, lint, jest 350/350, admin build, payment harness passed, migrations on a throwaway DB (no drift for new objects), every new admin endpoint 200 and pages render on the local backend.

## Walked on screen: sale to payout (2026-12-02, local backend + admin + iPhone 17 Pro simulator)

- Seller (QA) listed an iPhone 13 (8-step wizard, 6 photos) → admin approved → buyer bid → auction ended → order (₦250,100 + ₦3,500 delivery = ₦253,600; seller ₦235,094 after 6%) → paid with Paystack test card 4081 → seller "Send to hub" (drop-off QR) → admin Inspection hub: check in, 7/7 checks, ship (tracking), mark delivered → buyer "Yes, it's all good" → payout `ready`, in Payouts › Order escrow for the 6 pm run (run itself covered by the payment harness). Also seen working: missed-payment fee gate before bidding, declined saved card ("No money was taken").
- Fixed (uncommitted): photo picker error was raw ("Failed to read picked image…") → plain message; "1 bids" → "1 bid" (order page, auction cards); "Bidding is back on" showed a red lock → green tick; DB pool pinned to `TimeZone=UTC` (a Mac's local Postgres in Africa/Lagos put raw-SQL times an hour off, e.g. approved auctions ended an hour late locally; production is already GMT).
- Not walked: the 6 pm run in the app.

## Walked on screen: seller manage, failed hub check, payout account + 2-step (2026-12-02, uncommitted fixes)

- **Manage listing:** edit price/description ("Changes saved"), end (reason picked → Didn't sell + Relist), pause = Store details › Away mode (server blocks new listings). Fixed: seller home "Live now" rows and new-bid/approved notifications opened the buyer's auction page → now `ManageListing`.
- **Failed hub check** (wallet-paid GB-MX60KXGQ-EBF7): seller "Send to hub" → counter check-in (3 ID ticks, shelf A-03) → 5/7 with a note → seller saw "Didn't pass · choose", picked Collect → buyer wallet +₦53,600 (bid + delivery), `refunded`/`cancelled`, both handovers logged. Fixed: the counter couldn't find collection codes (`CL-MX60KXGQ-EBF7`; parser only took digits, real order numbers are `GB-<time>-<4>`) — `parseCounterCode` + exact-suffix lookup, tests added; buyer title "being refunded" → "was refunded" for wallet refunds.
- **Payout account + 2-step:** name mismatch refused in plain words ("TEST ACCOUNT … — payouts can only go to QA Gadgets Ltd"); 2-step by authenticator (password → key → code → on), banner gone; save with password → "Payout account added". Paystack test bank only resolves to "TEST ACCOUNT <number>", so the save path needed the QA seller's business name set to match for the walk (restored after).
- **Switches:** off state was white on white; every switch now uses Faint `#A9AEBB` off (themed screens: `textMuted`), per the guide's "grey when off".
- Local QA seller now has 2-step (authenticator) on and a Test Bank payout account.

## Just finished: ready for more than one server (2026-12-02, ROADMAP #14)

- One job runner across instances (Postgres advisory lock, standby takes over), per-auction auto-bid lock, Socket.io Redis adapter with `user:<id>` rooms, shared rate-limit store. `REDIS_URL` stays optional. See DECISIONS › Platform.
- Checked on the combined branch (with #21/#22): type-check all packages, backend lint, jest 257, `pnpm test:multi-instance` 16/16.
- Still one free Render instance in production (owner pays nothing until revenue); this only matters when a second instance is added.

## Checked on screen: #21 and #22 (2026-12-02, local backend + admin on :5173 + iPhone 17 Pro simulator)

- Admin: authenticator sign-in (5 wrong → "Too many wrong codes. Sign in again.", right code refused after), Settings › My account › Make new backup codes (wrong password refused → password → app code → 8 codes), Team › member › Reset 2-step (password → app code → toast), invite page (password → authenticator set-up → 8 backup codes → dashboard).
- Mobile (QA buyer, emailed codes only, no SMS): turn 2-step on (password), email change (password → emailed code; 5 wrong → "Request a new one" → new code → continues), delete account (gate opens; closed before deleting), sign-in code sheet (5 wrong → sheet closes, back to the form with "Sign in again"), turn 2-step off (password + emailed code). QA buyer left with 2-step off.
- Fixed while checking (uncommitted): admin sign-in now goes back to email + password after 5 wrong codes (`LoginPage.tsx`; `POST /auth/login/2fa` now returns `code: TOO_MANY_ATTEMPTS`); mobile Log in code sheet shows a wrong code inside the sheet, not as a toast behind its backdrop (`LoginScreen.tsx`); per-IP code limiter message is plain ("Too many codes tried. Wait 15 minutes, then try again.").
- Not checked: Google/Apple sign-in on a device (needs real accounts), the seller 2-step set-up screen.
- Code limits split (owner, 2026-12-02, uncommitted): checking a code 20 per 15 min per network (`RATE_LIMIT_OTP_MAX_REQUESTS`, production max 30), sending one 6 (`RATE_LIMIT_CODE_SEND_MAX_REQUESTS`, max 10). Checked locally: 21st check and 7th send get 429. **Render:** don't set the OTP value above 10 until this code is deployed (the old code refuses to start).

## Just finished: social sign-in through the 2-step gate (committed, 2026-12-01, ROADMAP #20)

- Backend: `auth.service.ts` now has one gate for every way in: `assertCanSignIn` (password login's account checks) + `finishSignIn` (2-step challenge unless the phone is trusted, else tokens). `socialLogin` uses both (checks inside its transaction, so a refused sign-in links nothing; P2002 race path too); `POST /auth/social` takes `device_id`/`device_label`, records admin sign-ins, maps paused admins to 403 and "provider off" to 503. `socialAuth.service.ts`: no client IDs → refused before calling Google/Apple; Google `iss` checked; Apple key built with `crypto.createPublicKey` (the old hand-built PEM was malformed, so Apple sign-in never worked). `env.ts` warns when deployed without `GOOGLE_CLIENT_IDS`/`APPLE_CLIENT_IDS`. `.env.example` and `render.yaml` (`sync: false`) list both; set them on staging/production or that sign-in is refused.
- Mobile: `authStore.socialLogin` returns the challenge like `login`; Log in opens its code sheet; Sign up / Register navigate to Log in with `challenge` in params. Old builds given a challenge don't sign in (SecureStore rejects the missing token) but show a raw "Invalid value provided to SecureStore…" toast, and the code is still sent.
- Checked: backend jest 157 (46 new: `socialAuth.service.test.ts`, `socialLogin.test.ts`), `pnpm -r type-check`, backend lint, payment E2E 27/27. Also checked on a throwaway backend with both lists blank: Google and Apple each answer 503 without calling the provider. Not checked: the app on a device, real Google/Apple tokens. The local `.env` sets both lists.

## Just finished: Redis optional (committed, 2026-11-30, ROADMAP #27)

- No `REDIS_URL` → no client, health says `redis: disabled`. Set but down → startup carries on (≤3 s wait), one warning per outage, background retries to 30 s. `/api/v1/health` is 503 only for Postgres; Redis is information only. `env.ts` no longer requires it. Files: `config/redis.ts` (rewritten), `app.ts` (health), `index.ts` (2 small edits on top of #26), `config/index.ts` (default `''`), `config/env.ts`, `.env.example`, `render.yaml` comment, SETUP/README/SECURITY/launch/env-audit docs. Redis is required again with ROADMAP #14 (DECISIONS › Platform). Render's `healthCheckPath` is now `/api/v1/health` (fails when Postgres is down; owner's call, DECISIONS › Platform); takes effect on the next blueprint sync.
- Checked on throwaway backends (port 3100, E2E DB, SMS/email/push blanked): unset, closed port (1 log line in 35 s), real Redis, Redis killed and restarted (down → reconnected), Postgres cut off (503 either way), SIGINT exit 0 each; production `validateEnvironment()` has no Redis error; payment E2E 21/21; `pnpm -r type-check`, backend lint.

## Just finished: one DB pool (committed, 2026-11-30, ROADMAP #26)

- One `pg` pool in `config/database.ts` for Prisma + raw SQL (`DB_POOL_MAX` 20, `DB_POOL_ACQUIRE_TIMEOUT_MS` 5 s), idle errors logged not fatal, admin Overview/Tasks ≤3 queries at a time, shutdown closes socket.io first. Load test: P2028 146 → 0, browsing p95 ~6.7 s → ~2.1 s (BUGS › Fixed). Local `.env` still says `DB_POOL_MAX=10` (works; raise to 20 to match prod). Files: `config/{database,prisma,index}.ts`, `index.ts`, `services/admin/overview.service.ts`, `.env.example`.

## Just finished: idempotency keys on money POSTs (committed, 2026-11-30, ROADMAP #25)

- `Idempotency-Key` honoured on fund, withdraw, order pay (wallet/checkout/transfer/USSD/saved card), missed-payment fee, bids, buy-now: `api/middlewares/idempotency.middleware.ts` + `services/idempotency/idempotency.service.ts`, table `idempotency_keys` (migration `20261130100000_idempotency_keys`, applied locally), expired rows cleared hourly by the job tick. Optional header (old builds unchanged). App: `postOnce` in `mobile/src/services/idempotency.ts`. See DECISIONS › Money, FLOW §11.
- Checked: payment E2E harness 21/21 (6 new replay checks over the real HTTP API; harness now fakes Paystack in-process and blanks SMS/email/push keys); `pnpm -r type-check`, backend lint; migrations on a clean DB; dev server smoke (buyer withdraw replayed). Not checked: the app on a device (Metro wasn't running); socket `bid:place` has no key (unused by clients).

## Just finished: gopaddi-style landing (committed in `04fa263`, PR #4, 2026-11-29)

- On top of `db4cfe7` (real app screenshots + softer reveals): new `Benefits.astro` "Why bid here" cards after the Statement section (4×2 grid on desktop; below 1100px the section pins and the row slides sideways); Live auctions is a pinned glass category story on desktop; app cards burst out of the product phone; panels open upwards from a clip. See DECISIONS › Platform.
- `astro.config.mjs` pre-bundles gsap and three, so Vite no longer re-bundles mid-load (that left Astro's dev toolbar on a 504).
- Checked in headless Chrome at 375/768/1440: rail pins and slides, story steps through all five categories with the panel held, category tap and search work during the story, every reveal settles, no sideways scroll, no console errors; reduced motion shows everything with nothing pinned. `pnpm type-check` (web) and ESLint on `motion.ts` pass. Not checked on a real phone.

## Earlier: landing page responsive (committed, 2026-11-29)

- `packages/web` now works at 320/375/768: mobile menu in `Nav.astro` (below 900px), smaller hero type and full-width CTAs on phones, the hero bid card fits at 320, Guarantees 2×2 on tablet / stacked on phones, How it works 2 + full-width third step on tablet, the web mock in ProductShowcase drops its sidebar on phones, Live auctions shows categories first when stacked, 44px touch targets (nav, hero bid, footer links), 64px phone section spacing everywhere. `motion.ts`: the lone Get-the-app phone no longer slides in from off-centre on phones. See DECISIONS › Platform.
- Checked: no element past the viewport at 320/375/768; desktop element boxes, colours and type identical at 1024/1280/1440; `pnpm type-check` (web) and ESLint on `motion.ts` pass. Prettier already failed on `motion.ts` / `global.css` before this change.
- The running dev server on 4321 serves a stale Vite dep cache (504 on Astro's dev toolbar only); restart it to clear that console error. Before/after 375px screenshots are in the session notes folder.

## Just finished (committed in `c4d4e52`, 2026-11-28)

- **₦5,000 fee after a missed payment** (owner's rule): migration `20261128210000_missed_payment_fee`, `assertCanBid` in `placeBid`/`buyNow`, `POST /me/missed-payments/fee` (wallet, locked, once), Account screen pay button, all copy (app, terms, help, landing).
- **Money fixes from the review:** order row lock on every payment/expiry path, extra or late charges refunded and reported, wallet lock in `placeBid`, expiry idempotent, job ticks can't overlap.
- **Security fixes:** public gadget list limited to public statuses, auction create/relist gated by `requireSellerKyb`, case evidence URLs restricted, bank-name lookup rate limited.
- **Realtime:** mobile socket rewritten (single socket, fresh token per reconnect, backoff, rooms re-joined, foreground reconnect, polling fallback); distinct server handshake errors; offline ping uses `/healthz` with backoff.
- **Tests:** payment E2E harness at 15 checks, all passing. Proposal doc for a price-scaled deposit (Claude Docs).
- Earlier today (committed): auction locks, atomic buy-now, live `order:updated`, docs.

## Just finished: admin Settings, team roles (committed in `c4d4e52`, 2026-11-28)

- Pasted Settings board built: `/settings/team` (stats, Active/Invited/Suspended), `/settings/team/:id` (Access/Activity/Sign-ins; sign out everywhere, reset 2-step, suspend, remove), `/settings/invite` (role picker, role summary, real email preview), `/settings/roles` (role cards, None/View/Manage per area, create/delete role, Members, Approvals), `/settings/account` (profile, password, authenticator + backup codes, devices). `/invite/:token` accepts invites. App versions/maintenance moved to Fees & rules. Old `/admins` redirects to Team.
- Backend: migration `20261128220000_admin_team_roles` (applied locally; existing admins → Super admin), `services/admin/permissions.ts` (route → area, enforced in `adminOnly`), `team.service.ts`, `adminTeam.routes.ts`, `auth/backupCodes.ts`, `auth/sessions.ts`; access tokens carry `sid`. See DECISIONS › Admin.
- Checked in the browser with a real Hub staff account made through the invite flow (removed afterwards): nav and pages hidden, API refuses money/team/KYB/audit/settings, backup-code sign-in, sign out everywhere ends the session at once, removed member can't sign in.
- **Heads-up:** money pages (payouts, payments) now need 2-step on. Current local admins have it off, so they'll see "Turn on 2-step sign-in" until they set up an authenticator in My account.
- Authenticator set-up shows a QR code (`qrcode` added to admin-dashboard with approval; checked it decodes to the right `otpauth://` link).
- Every admin table now pages (see DECISIONS › Admin, "Every admin table pages"). `GET /admin/team/:id/sign-ins` now returns only `{ sessions }`; the history moved to `/sign-ins/history?page=`. Checked in the browser: activity 2 pages, buyer orders 11–17, seller listings 3 pages in status order, Tasks paging + reset on filter.
- Not done: Overview still shows money totals to every role; "Where" is the IP (no geo lookup); `pages/UsersPage.tsx` is now unused.

## Next up

Open review findings are in BUGS.md › Open and ROADMAP #23–28. #20–22 are done (above; #21–22 uncommitted). ROADMAP #14 (multi-instance) is in progress in another worktree.

## Gotchas for the next session

- Several sessions may share this checkout. `git status` before you start; leave files you didn't touch alone.
- Redis is optional (ROADMAP #27): with `REDIS_URL` unset the backend runs without it; set but down → one warning, health still 200. Local `.env` still sets it, so the dev server connects to the local Redis.
- Running `pnpm type-check` in `packages/web` (it runs `astro sync`) while `astro dev` is up can leave the dev server on stale component CSS or a dead dep cache. If the landing looks wrong or won't load, restart the dev server (clear `packages/web/node_modules/.vite` if 504s persist). Edits to a component's `<style>` can also fail to reach the running dev server (the HTML updates, the CSS doesn't); restart it.
- Physical iPhone needs a dev build (Expo Go on device is SDK 58; the app is SDK 54).
- Paystack test mode: only 3 real bank-account resolves per day; test bank code `001` resolves anything.
- The local Termii key is live — dev code avoids sending SMS; keep it that way.
- Anything that changes an auction's price, end time or status must take `lockAuction(tx, id)` first.
