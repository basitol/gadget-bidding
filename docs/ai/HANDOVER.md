# Handover

Living state of the work. **Read at the start of every session; update before you stop.** Keep it short — replace stale lines, don't append a diary. Long-term reasoning goes in [DECISIONS.md](DECISIONS.md); cross-session detail is also in Context Engine memory (`session_recall("<topic>")`).

_Last updated: 2026-11-28_

## Where things are

- **Branch:** `feat/buyer-app-revamp`. Pushed to `origin` through `2ebdf48`. Other local branches: `feat/admin-dashboard-match-login`, `claude/keen-matsumoto-0998eb` (its useful commit was cherry-picked; treat as stale).
- **Uncommitted:** the correctness fixes listed under "Just finished" (not yet committed), plus another session's in-progress seller hub screens.
- **Checks (2026-11-28, with the fixes):** `pnpm -r type-check` passes for all 5 packages (mobile included now); backend lint clean; payment E2E harness 10/10 on a throwaway DB; socket auth + `order:updated` checked with a real socket client. Local dev DB has every migration applied, including `20261128200000_order_update_notify`.

## In progress (another session)

Seller hub screens on mobile (`screens/sell/hub/*`, `services/sellerHub.service.ts`, admin `lib/hubApi.ts`, `BackofficePage`). Backend hub routes are wired. Check `git status` before editing these files.

## Just finished (uncommitted)

- **Bidding:** `lockAuction()` row lock in `placeBid`, `buyNow`, `endAuction`; `endAuction` skips auctions a late bid extended (`AuctionNotDueError`); `placeBid` refuses inactive accounts.
- **Buy-now:** order created inside the buy-now transaction (`buyNow(…, afterBid)` + `createOrderFromAuctionInTx`).
- **Holds:** `releaseHold(bidId, tx)`; `endAuction` releases losers' holds in its own transaction.
- **Payments:** all naira→kobo conversions rounded.
- **Sockets:** handshake checks the account is active; socket bids run the app-version gate; admins join an `admins` room.
- **Admin live updates:** migration `20261128200000_order_update_notify` (trigger → `pg_notify`) + `services/socket/orderUpdates.ts` (LISTEN → `order:updated` to admins).
- **Tooling/docs:** backend lint fixed; mobile `type-check` script; `bull` / `crypto` and dead `migrate:*` scripts removed; payment E2E harness updated to current rules with 4 new checks; `README.md`, `SETUP.md`, `docs/launch-checklist.md` refreshed.

## Next up

See [ROADMAP.md](ROADMAP.md). Waiting on the owner for the "needs decision" rows (missed-payment window, review targets, live payouts, buyer withdrawals, SDK upgrade, OTA) and the OK to delete the root `app.json`/`eas.json`. Engineering next: test `runDuePayouts`, add jest unit tests, multi-instance readiness.

## Gotchas for the next session

- Several sessions may share this checkout. `git status` before you start; leave files you didn't touch alone.
- Run Redis locally — the backend won't start without it.
- Physical iPhone needs a dev build (Expo Go on device is SDK 58; the app is SDK 54).
- Paystack test mode: only 3 real bank-account resolves per day; test bank code `001` resolves anything.
- The local Termii key is live — dev code avoids sending SMS; keep it that way.
- Anything that changes an auction's price, end time or status must take `lockAuction(tx, id)` first.
