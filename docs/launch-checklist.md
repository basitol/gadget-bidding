# GadgetBid Launch Checklist

## Payment Correctness

- Wallet funding: initialize Paystack funding, complete webhook, verify wallet balance, and reject duplicate webhook credits.
- Order Paystack payment: initialize from unpaid order, verify payment, release bid commitment hold, move order to processing, and notify buyer, seller, and backoffice.
- Wallet order payment: require full order balance, deduct total amount once, release bid commitment hold, and reject locked wallets.
- Refunds: cancel paid order, credit buyer wallet once, prevent duplicate refund transactions, and hold seller payout.
- Seller payout: a paid order moves to ready payout only after the buyer confirms delivery (or 48 hours pass with no case); admin payout paid credits seller once, and duplicate payout attempts are blocked.
- Paystack sandbox: complete `docs/paystack-sandbox-runbook.md` for wallet funding, order payment, duplicate webhook replay, invalid signature rejection, and Paystack delivery logs.

## Backoffice Operations

- Seller action: paid processing order can only move to sent to backoffice.
- Backoffice receiving: admin moves sent to backoffice to received by backoffice.
- Shipping: admin adds/updates tracking number and moves order to shipped.
- Delivery: buyer confirms delivered, then payout moves to ready.
- Disputes: buyer or seller opens dispute, payout moves/holds for review, admin resolves with clear notes.

## Bid Commitment Rules

- Bidder must have at least ₦1,000 available wallet balance before their first bid on an auction.
- Each bidder has one ₦1,000 commitment hold per auction. It reduces their available balance, not their balance.
- When the auction ends, every losing bidder's hold is released. The winner's hold is released when they pay.
- Winner must pay within 24 hours.
- Missed payment keeps the ₦1,000 and records a missed payment. The account is not suspended and there is no extra penalty. 3 missed payments in 90 days pause bidding for 30 days.
- The order is offered to the next bidder for 12 hours (saying no is free). If they accept, they have 24 hours to pay.

## Production Readiness

- Environment: run the production env audit and verify `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, Paystack live keys/webhook URL, `FRONTEND_URL`, `MOBILE_APP_URL`, mobile API URL, and socket URL. `REDIS_URL` is optional on one instance and required before scaling to two or more (ROADMAP #14).
- Webhooks: verify Paystack signature in production, replay a signed staging webhook, and confirm webhook URL points to the production backend.
- Admins: create at least two admin accounts and remove test admin credentials.
- Backups: schedule automated PostgreSQL backups and test one restore before launch.
- Logging: confirm API errors, Paystack events, webhook failures, auction expiry, order expiry, and payout actions are logged.
- Rate limits: confirm auth, refresh, wallet funding, payment verification, and bid endpoints are rate limited appropriately.
- Data cleanup: remove seed/test users, test gadgets, test auctions, and fake payments from production.
