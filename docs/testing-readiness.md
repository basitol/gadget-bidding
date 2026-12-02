# Testing Readiness

Use this before controlled buyer/seller/admin testing. The goal is to make staging repeatable, not perfect.

## 1. Prepare staging backend

Staging must have its own PostgreSQL database (Redis is optional), API URL, socket URL, Paystack sandbox keys, and webhook URL. Do not point staging mobile/admin clients at a local laptop API.

Required first pass:

```bash
cd packages/backend
pnpm db:migrate
pnpm env:audit
```

### Render build settings

Use these on Render for the backend service:

- Build command: `pnpm install --frozen-lockfile && pnpm --filter @gadget-bidding/shared build && pnpm prisma:generate && pnpm build`
- Start command: `pnpm db:migrate && pnpm start`

Do not run `corepack enable` in Render. It attempts to write into `/usr/bin` and fails on the Render filesystem.

If this is a brand-new database, also run the empty DB validation from `docs/db-readiness.md` against a throwaway database before touching the staging DB.

## 2. Seed known test accounts

The staging seed is idempotent. It creates or updates one admin (Super admin), one approved seller, one buyer, core gadget categories, a default buyer address, and one active low-price demo auction.

This repo is public, so the seed has **no default passwords**. Pick your own, at least 10 characters with upper case, lower case and a number, and keep them in a password manager, not in the repo:

```bash
cd packages/backend
STAGING_SEED_CONFIRM=seed-gadgetbid-staging \
STAGING_SEED_ADMIN_PASSWORD="..." \
STAGING_SEED_SELLER_PASSWORD="..." \
STAGING_SEED_BUYER_PASSWORD="..." \
pnpm seed:staging
```

It refuses to run if a password is missing or weak, and it never prints passwords.

Default accounts:

| Role   | Email                   | Phone           | Purpose                                        |
| ------ | ----------------------- | --------------- | ---------------------------------------------- |
| Admin  | `admin@gadgetbid.test`  | `+999000000001` | Admin dashboard, approvals, orders, audit logs |
| Seller | `seller@gadgetbid.test` | `+999000000002` | Seller app listing and auction tests           |
| Buyer  | `buyer@gadgetbid.test`  | `+999000000003` | Buyer app bidding, wallet, payment tests       |

Phones must be `+999` numbers (no country uses that code, so a live SMS key can't text a stranger) and emails must end in `@example.com` or `@gadgetbid.test`. The seed refuses anything else.

**Testing emailed codes (password reset, email 2-step):** `@gadgetbid.test` addresses receive nothing. Add `STAGING_SEED_OWN_INBOX` with one inbox you own and the accounts use tagged copies of it:

```bash
STAGING_SEED_OWN_INBOX="you@gmail.com" \
STAGING_SEED_CONFIRM=seed-gadgetbid-staging \
STAGING_SEED_ADMIN_PASSWORD="..." STAGING_SEED_SELLER_PASSWORD="..." STAGING_SEED_BUYER_PASSWORD="..." \
pnpm seed:staging
```

This makes `you+admin@gmail.com`, `you+seller@gmail.com` and `you+buyer@gmail.com`. Gmail (also Outlook, iCloud, Fastmail) delivers anything sent to `you+something@` into `you@`, so all three accounts' emails land in your one inbox. Any other real address is refused. Running the seed again without the variable switches the accounts back to the `@gadgetbid.test` addresses (accounts are matched by email or phone, so nothing is duplicated).

Optional seed knobs:

- `STAGING_SEED_{ADMIN,SELLER,BUYER}_PHONE`, `_EMAIL`, `_NAME` override the defaults above (same rules).
- `STAGING_SEED_BUYER_WALLET=10000` sets the buyer wallet balance (default 10000; admin and seller 0).
- `STAGING_SEED_CREATE_AUCTION=false` skips the demo auction.

The admin starts with 2-step sign-in off: turn it on in Settings › My account before opening money pages.

## 3. Point clients to staging

Configure mobile and admin dashboard with staging values:

- API base URL points to staging `/api/v1`.
- Socket URL points to the staging backend host.
- Paystack is in sandbox mode.
- Push/SMS/email providers are either sandboxed or explicitly allowed for test accounts.

Then verify:

- Admin login stays alive after several minutes.
- Buyer and seller login stays alive after app background/foreground.
- Notifications appear for seller-created gadget, auction creation, bid placed, payment action, and support message.

## 4. Run controlled smoke flow

Run this once after every staging deploy:

1. Seller signs in and lists a gadget.
2. Admin approves the gadget.
3. Seller creates/starts an auction.
4. Buyer funds wallet with Paystack sandbox.
5. Buyer places a bid and wins or uses buy-now.
6. Buyer pays order with Paystack and with wallet in a separate run.
7. Seller confirms drop-off to backoffice.
8. Admin marks backoffice received, shipped, delivered, payout ready, then payout paid.
9. Admin checks notifications, audit logs, users, seller profile, orders, payments, and support.
10. Buyer checks order status and saved address.

## 5. Run automated checks

```bash
cd packages/backend
ADMIN_SMOKE_API_URL="https://staging-api.example.com/api/v1" \
ADMIN_SMOKE_PHONE="+999000000001" \
ADMIN_SMOKE_PASSWORD="<the STAGING_SEED_ADMIN_PASSWORD you chose>" \
pnpm smoke:admin
```

For payment correctness, run the payment E2E harness against a throwaway database and run the Paystack sandbox manual checks in `docs/paystack-sandbox-runbook.md`.

## 6. Testing exit criteria

Controlled testing can start only when:

- `pnpm db:migrate` passes on staging.
- `pnpm env:audit` passes for staging configuration.
- `pnpm seed:staging` completes and the seeded accounts sign in with the passwords you chose.
- Admin dashboard smoke passes.
- One buyer/seller/admin manual smoke flow completes without direct database edits.
- Paystack sandbox wallet funding and order payment both verify correctly.
