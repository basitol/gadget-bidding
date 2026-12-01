# Payment E2E Harness

This harness verifies GadgetBid money-state correctness against a throwaway PostgreSQL database. It does not charge real cards. Paystack is answered inside the harness process (never called), any other outbound axios call is blocked, and SMS/email/push keys are blanked. CI runs it on every pull request and push to `main` (`.github/workflows/ci.yml`).

## What it covers (27 checks)

- Paystack webhook signature verification.
- Wallet funding, and the same funding processed twice (webhook + verify) credits once.
- Paystack order payment, processed twice, pays once.
- Wallet order payment and refunds (refund twice refunds once).
- Payout waits for buyer confirmation, then pays once.
- Missed payment: ₦1,000 commitment kept, miss recorded, no suspension, second-chance offer to the next bidder.
- ₦5,000 fee blocks bidding until paid once from the wallet (two taps at once pay once).
- 3 missed payments in 90 days pause bidding for 30 days; a miss older than 90 days doesn't count.
- Simultaneous equal bids: only one wins. Parallel bids can't hold more than the wallet has.
- Buy-now creates its order atomically. Auction end releases losers' holds in the same transaction.
- Order changes notify admins on commit only.
- Two charges for one order: paid once, the extra refunded. A late payment after reassignment is refunded.
- Overlapping expiry runs act once.
- Idempotency keys through the real HTTP API: wallet funding, wallet order payment, saved-card payment, withdrawal and bids each run once; bad key, key moved to another endpoint, stuck claim, expiry and clean-up.
- **The 6 pm seller payout run (`runDuePayouts`)**, with payouts not live (today's setting):
  - one batch per seller for the orders ready by that 6 pm (not ones with an open case, not unconfirmed ones, not ones that became ready after it); pending charges taken whole, oldest first, while something is left (a bigger one waits); amount, charges total, order count, reference `PO-<Lagos date>-…`, account details; nothing sent to Paystack and the seller wallet untouched;
  - sellers with no payout account, no 2-step, a pause after an account change, a listings hold, or a suspended account are counted and left ready; a pause that ended before the 6 pm doesn't hold the payout;
  - a repeat run in the same window, two runs at once in one process (the `running` flag), and two servers at once (the advisory lock) still make one batch;
  - our team marks paid by hand once (a second Mark paid is refused); Mark failed puts orders back to ready and charges back to pending, and the next 6 pm makes a new batch; the seller is told each time.
- **The 6 pm run with payouts live** (`SELLER_PAYOUTS_LIVE` switched on in-process only; Paystack answered in-process):
  - one transfer per batch, to the seller's saved account, in whole kobo (₦80,000.29 → 8,000,029); a repeat run sends nothing more; staff can't mark it paid by hand while Paystack has it; the signed `transfer.success` webhook settles it, and a replayed webhook changes nothing;
  - Paystack refuses a transfer → payout failed with Paystack's reason, orders and charges back for the next 6 pm, which sends it; a transfer stuck "starting" is checked with Paystack: never received → queued and sent once on the next tick; already paid → settled without sending again.

## Run locally

Create a throwaway database whose name contains `_payment_e2e`, then run:

```bash
cd packages/backend
PAYMENT_E2E_DATABASE_URL="postgresql://USER:PASSWORD@HOST:5432/gadget_bidding_payment_e2e" pnpm test:payments:e2e
```

The script refuses to run unless `PAYMENT_E2E_DATABASE_URL` contains `_payment_e2e`.

Recommended order for launch validation:

1. Run `pnpm test:payments:e2e` against the throwaway database.
2. Run `pnpm smoke:admin` against staging or production API.
3. Complete the manual Paystack sandbox checks below.

## Paystack sandbox boundary

The harness validates internal wallet/order/refund/payout state transitions by simulating successful Paystack callbacks. Before launch, also run one manual Paystack sandbox card transaction for:

- Wallet funding initialization and verification.
- Order payment initialization and verification.
- Live Paystack webhook delivery with the production-style webhook secret.

Those sandbox transactions should land in the same service paths covered by this harness.
