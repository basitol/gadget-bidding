# Go live: the owner's steps

What has to happen, in order, to open Gadgets Bidding to real buyers and sellers. Steps marked **(you)**
need your accounts or keys; everything else is in the code already. Hosting stays free (owner's choice,
2026-12-02): Render free web service kept awake, Supabase free database, Vercel for the admin and web.

## 1. Database: Supabase (free, always on)

Neon's free plan allows about 100 compute-hours a month; an always-awake backend needs about 186, so the
live database moves to Supabase (free plan runs all the time, 500 MB).

1. **(you)** supabase.com → New project. Region: the West US one closest to Oregon. Set a strong database
   password and keep it in your password manager.
2. **(you)** Project Settings → Database → Connection string → **Session pooler** (port 5432, works with
   Render's IPv4 and keeps `LISTEN` and advisory locks). Put it in `packages/backend/.env` as
   `SUPABASE_DATABASE_URL=…` with your password in place of `[YOUR-PASSWORD]`. Don't paste it in a chat.
   Add `?sslmode=require&uselibpqcompat=true` to the end wherever the app uses it (Render). Checked
   2026-12-02: without it node-pg connects unencrypted; plain `sslmode=require` is refused because
   Supabase signs its certificates with its own authority. LISTEN/NOTIFY and advisory locks work through
   the session pooler. (Done: all migrations are applied on Supabase.)
3. Set up the schema (from the repo root; reads the URL from `.env` without printing it):
   `DATABASE_URL="$(grep '^SUPABASE_DATABASE_URL=' packages/backend/.env | cut -d= -f2-)?sslmode=require&uselibpqcompat=true" pnpm --filter @gadget-bidding/backend exec prisma migrate deploy`.
   Neon only has test data (3 QA accounts), so nothing is copied over: the migrations create the device
   models, categories and built-in admin roles.
4. **(you)** Render → the API service → Environment → `DATABASE_URL` = the same Session pooler URI plus
   `?sslmode=require&uselibpqcompat=true`, and `FRONTEND_URL=https://admin.gadgetsbidding.com` → Save
   (it redeploys). Check `https://api.gadgetsbidding.com/api/v1/health` says `postgres: ok`.
5. Keep the Neon project a week as a fallback, then delete it.

Backups: Supabase's free plan has no downloadable backups. Until the app pays for a plan, take a weekly
`pg_dump` yourself and keep it somewhere private (never in this public repo).

## 2. The first admin

```bash
BOOTSTRAP_ADMIN_EMAIL=you@gadgetsbidding.com BOOTSTRAP_ADMIN_NAME="Your Name" \
  DATABASE_URL="$(grep '^SUPABASE_DATABASE_URL=' packages/backend/.env | cut -d= -f2-)?sslmode=require&uselibpqcompat=true" FRONTEND_URL=https://admin.gadgetsbidding.com \
  pnpm --filter @gadget-bidding/backend bootstrap:admin
```

It prints a Super admin invite link (72 hours). Open it yourself: set a password, an authenticator app and
save the backup codes. Then invite a second admin from Settings › Team (cancels and payouts with bids need
two admins). Don't create QA/test accounts on the live database.

## 3. Render environment (you)

Run through `docs/production-env-audit.md`. The ones that matter for launch:

- `APP_ENV=production`, `NODE_ENV=production`.
- Paystack **live** keys (`PAYSTACK_SECRET_KEY` `sk_live_…`, public key in the app build).
- `JWT_SECRET`, `JWT_REFRESH_SECRET`, `TWO_FACTOR_KEY`: long random values, set once.
- `FRONTEND_URL=https://admin.gadgetsbidding.com`.
- Email: `RESEND_API_KEY` and `EMAIL_FROM` on a verified domain (codes go by email; SMS is on hold).
- `EXPO_ACCESS_TOKEN` for push.
- Leave `SELLER_PAYOUTS_LIVE` unset at first: payouts and buyer withdrawals wait, and the team pays by hand
  from Payouts. Turn it on (`true`) only after one live Paystack transfer to your own account has worked.

## 4. Paystack dashboard (you)

- Settings → API Keys & Webhooks → Live webhook URL: `https://api.gadgetsbidding.com/api/v1/webhooks/paystack`.
- Make sure charge, transfer, **refund** and **dispute** (chargeback) events are sent: the API now records
  failed refunds and chargebacks and holds the seller's payout while a chargeback is open.
- Transfers: turn off OTP for transfers if you'll switch payouts on (Paystack requires it for API transfers).

## 5. Ship the code

1. Merge PR #12 into `main` (and apply any new migration to Supabase first, step 1.3, before Render deploys).
2. The keep-awake GitHub Action starts on `main` (every 5 minutes); check Actions › "Keep API awake" runs green.
3. Vercel: admin `VITE_API_URL=https://api.gadgetsbidding.com/api/v1`, `VITE_SOCKET_URL=https://api.gadgetsbidding.com`.
   The admin's security policy only allows `api.gadgetsbidding.com`; a different API host must be added in
   `packages/admin-dashboard/vercel.json`.

## 6. The app (you)

- `cd packages/mobile && eas build --platform all --profile production`, then `eas submit`.
- Store listings: screenshots are in `packages/web/public/img/app/`.
- Set the minimum app version in admin Settings once the store versions are live.

## 7. Smoke test on the live site

1. Sign up as a buyer and as a seller (real email), get the seller approved, list an item, bid, win, pay
   with a real card (small amount), drop at the hub, check in, pass, deliver, confirm.
2. Refund it from admin ("mark refunded") and check the money goes back to the card.
3. Watch Overview › Setup in admin: every row should be done.
