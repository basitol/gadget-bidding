# Architecture

Map of the stack as it is in code (verified 2026-11-28). For *why*, see [DECISIONS.md](DECISIONS.md); for runtime sequences, [FLOW.md](FLOW.md); for the plain-English version, [MENTAL-MODEL.md](MENTAL-MODEL.md).

## Packages

| Package | What | Tech | Deployed to |
| --- | --- | --- | --- |
| `packages/backend` (`@gadget-bidding/backend`) | REST API + sockets + background job | Node, Express 4, TypeScript, Prisma 7 (`adapter-pg`), PostgreSQL, socket.io | Render (`render.yaml`, staging blueprint) |
| `packages/mobile` (`mobile`) | Buyer, seller and store-staff app (one binary) | Expo SDK 54, RN 0.81, React 19, zustand, React Navigation 7 | EAS (`packages/mobile/eas.json`), stores |
| `packages/admin-dashboard` | Team back office | Vite 5, React 18, Tailwind 4, shadcn | Vercel |
| `packages/web` | Public landing, privacy, terms, App Links | Astro 6 static, GSAP, three.js | Vercel (`www.gadgetsbidding.com`) |
| `packages/shared` | Types, constants, roles, device profiles, seller policy | Plain TS → CJS `dist/` | Built on `postinstall`; consumed by backend, mobile, admin (not web) |

```mermaid
flowchart LR
  subgraph Clients
    M[Mobile app<br/>buyer · seller · staff]
    A[Admin dashboard]
    W[Landing site]
  end
  subgraph Backend[Backend on Render]
    API[Express /api/v1]
    S[socket.io]
    J[auction.job.ts<br/>30 s tick, one instance]
  end
  DB[(PostgreSQL)]
  R[(Redis<br/>optional; 2+ instances)]
  M -- HTTPS + JWT --> API
  A -- HTTPS + JWT --> API
  M <-- websocket --> S
  A <-- websocket --> S
  API --> DB
  J -- job lock --> DB
  S -. adapter pub/sub .-> R
  API -. shared rate limits .-> R
  API --> PS[Paystack]
  PS -- webhooks --> API
  API --> CL[Cloudinary]
  API --> RS[Resend email]
  API --> TM[Termii SMS]
  API --> EX[Expo push]
```

## Backend (`packages/backend/src`)

### Layout
- `index.ts` — startup: `validateEnvironment()` → Prisma connect → `connectRedis()` (optional: skipped when `REDIS_URL` is unset; never throws, waits ≤3 s, retries in the background) → `initializeSocket` (attaches the Redis adapter when `REDIS_URL` is set) → `startAuctionJob()` → listen. Graceful shutdown on SIGTERM/SIGINT: socket.io close (drops websockets, then closes the HTTP server) → job stopped (waits ≤3 s for a running tick, then releases the job lock so another instance takes over) + LISTEN stopped → the adapter's Redis connections, then the shared one (only if connected) → the lock session → `disconnectDatabase()` (Prisma, then the pool, once); forced exit after 5 s.
- `app.ts` — middleware and route mounting.
- `api/routes`, `api/controllers`, `api/middlewares` (auth, appGate, security/rate limits + `rateLimitStore.ts` (shared counts in Redis), upload, validation, idempotency), `api/validators` (express-validator).
- `services/<domain>/` — business logic: address, admin, app, auction, audit, auth, bidding, buyer, gadget, idempotency, locks (Postgres advisory locks: job runner, auto-bids), media, notification, order, payment, risk, seller, socket, support, wallet.
- `config/` — `env.ts` (startup checks), `index.ts` (config object, loads `packages/backend/.env`), `prisma.ts` (client + global `omit` + interactive-transaction `maxWait`/`timeout`), `database.ts` (**the one `pg` pool**, shared by Prisma's adapter and the raw-SQL helpers `query`/`transaction`; `DB_POOL_MAX`, acquire timeout, idle errors logged), `redis.ts` (optional client, `getRedisClient()`, `getRedisStatus()` → `disabled`/`ok`/`down`; used by the socket adapter and the rate-limit store). Postgres connections per instance = pool max + 1 LISTEN (`services/socket/orderUpdates.ts`) + 1 advisory-lock session (`services/locks/advisoryLocks.ts`), i.e. 22 by default.
- `jobs/auction.job.ts` — the only scheduler; `jobs/jobRunner.ts` decides which instance runs it.
- `utils/` — jwt, otp, password, logger, response, errors, `wallet-balance.ts` (`applyBalanceDelta`), `bidderLabel.ts`.
- `generated/prisma` — generated client (gitignored; `build` copies it to `dist/`).
- `database/` — **legacy** `schema.sql` and SQL migrations. Not used for deploys.

### Middleware order (`app.ts`)
trust proxy (deployed) → helmet → cors → **`/api/v1/webhooks` with `express.raw`** → `express.json` (10 MB) → polling + global rate limiters → morgan (dev) → health (`/health`, `/healthz`: no checks; `/api/v1/health`: 503 only when Postgres fails; Redis and `job_runner` (`running`/`standby`) reported for information) → `GET /wallet/verify` (Paystack browser callback) → static `/uploads` → routers → 404 → error handler.

### Routes (all under `/api/v1`)
| Prefix | Purpose |
| --- | --- |
| `/auth`, `/auth/seller`, `/auth/staff` | Sign-up (phone OTP, email-first, seller, staff join), login, social, 2-step, "Confirm it's you" (`/auth/reauth`), refresh, logout, password reset |
| `/me` | Buyer profile, privacy, watchlist, auto-bids, saved searches, cards, pay-with-card, ratings, missed payments, contact change, account delete |
| `/auctions` | Browse, facets, detail (counts views), create/update/cancel/relist, report |
| `/bids` | Place bid, buy-now, my bids |
| `/gadgets` | Categories, listing config, device check, price hint, image upload, create/update listing, approve/reject |
| `/orders` | Purchases/sales, address, delivery, pay (Paystack card, bank transfer, USSD, wallet), fulfilment, confirm delivery, disputes, second-chance offer |
| `/wallet` | Balance, transactions, fund, verify payment, withdraw, banks, resolve account |
| `/cases` | Dispute thread, video, return, seller reply/files/second review |
| `/addresses`, `/notifications`, `/support`, `/stores` | Address CRUD; notifications, push token, prefs; support chat; public store page + follow |
| `/seller/*` | Application, payouts, store, insights, close, tabs (home/listings/orders/notifications/drop-off codes), payout account, manage listing, listing pause, hub |
| `/staff` | Store staff's own hub pass (hub code, drop-offs, collections, mark dropped off) |
| `/admin/*` | Overview, queues, search, people & restrictions, seller applications, gadgets/listing review, listing additions, auctions, orders & inspection, disputes, payments, seller payouts, listing reports, device models, audit logs, support, data requests, app config, hub |
| `/files/private` | Signed links for private seller documents |
| `/app-config` | Public min/latest app version and maintenance state |
| `/webhooks/paystack`, `/webhooks/monnify` | Payment webhooks (raw body, signature checked) |

Route files live in `api/routes/*.routes.ts`; mount order in `app.ts` matters (e.g. `/admin/listing-reports` before `/admin`).

### Auth
- Roles: `bidder` (buyer) · `seller` · `admin` · `staff` (`shared/src/roles.ts`).
- JWT access (`JWT_SECRET`) + refresh (`JWT_REFRESH_SECRET`, stored in `refresh_tokens`, not rotated on refresh). `utils/jwt.ts`, `services/auth/auth.service.ts`.
- `authenticate` loads the user on every request (blocks inactive; `ACCOUNT_PAUSED` for paused admins; store staff go through `services/seller/staffPermissions.ts`: store routes run as the owner's seller account with `req.staff` set, owner-only routes get 403 `OWNER_ONLY`, unmapped routes 403 `NOT_FOR_STAFF`). Guards: `authorize`, `sellerOnly`, `requireSellerKyb` (→ `whyCantList`), `adminOnly`, `optionalAuth`.
- 2-step: email / TOTP / SMS (`twoFactor.service.ts`, `totp.ts`), trusted devices (max 10).
- Every typed code (sign-up, password reset, 2-step challenge incl. app and backup codes, 2-step set-up, email/phone change, "Confirm it's you") gets 5 guesses: `codeAttempts.ts` counts each guess on its `user_verifications` row (`attempts`) in one `UPDATE … WHERE attempts < 5 RETURNING` before comparing.
- Sensitive changes (email/phone change, 2-step on/off/set-up, backup codes, member 2-step reset, account delete) need a `reauth_token` from `POST /auth/reauth` (password, plus the 2-step code when on; Google/Apple accounts may use an emailed code instead): `reauth.service.ts` `requireReauth`. Tokens are `user_verifications` rows, 5 min, bound to the user and session (`sid`).
- Social: Google (tokeninfo vs `GOOGLE_CLIENT_IDS`), Apple (JWKS vs `APPLE_CLIENT_IDS`); either list unset → that provider is refused. Then the same gate as password sign-in (incl. 2-step).
- Admin: same login; one role each (`admin_roles`, Settings › Roles & permissions). `adminOnly` checks the route's area (`services/admin/permissions.ts`), audits every mutation and refusal, and rate-limits. Team, invites, roles, My account: `services/admin/team.service.ts`, routes `adminTeam.routes.ts` (`/admin/me|team|roles|approvals`) and `/auth/team-invite/:token`. `pnpm create-admin` makes a Super admin; everyone else is invited.

### Realtime (`services/socket/socket.service.ts`)
One namespace. Handshake verifies the JWT **and** that the account exists and is active; it also reads an optional `appVersion` (auth field or `x-app-version` header). Rooms: `auction:{id}`, `support:{threadId}`, `user:{id}` (every socket of a signed-in user; `emitToUser` targets it), and `admins` (every admin socket). With `REDIS_URL` set, `services/socket/socketAdapter.ts` attaches `@socket.io/redis-adapter` (pub/sub copies of the shared client, channel prefix `gb:<APP_ENV>:socket.io`), so every room emit reaches sockets on every instance; without it (or while Redis is down) emits reach only the instance's own sockets.
- Client → server: `auction:join|leave`, `bid:place`, `support:join|leave`.
- Server → client: `auction:state`, `bid:placed`, `bid:outbid`, `bid:confirmed`, `bid:error`, `auction:ended`, `auction:won`, `auction:ending_soon`, `auction:extended` (maintenance give-back only), `notification`, `support:message`, `order:updated` (to `admins`), `error`.
- `order:updated` comes from Postgres: trigger `orders_notify_update` calls `pg_notify('order_updated', id)` on commit when an order is created or its payment/fulfilment/payout status changes; `services/socket/orderUpdates.ts` keeps one LISTEN connection (auto-reconnect) and forwards to **this instance's** admins only (`io.local`: every instance listens, so a normal emit would reach each admin once per instance through the adapter).

### Background work (`jobs/auction.job.ts`)
One `setInterval`, every 30 s (no Bull, no cron), started on every instance; each tick first calls `jobRunner.check()` (`jobs/jobRunner.ts`) and only the instance holding the job lock runs it: a Postgres session advisory lock (key `(724100, 1)`) on the instance's dedicated lock connection, re-verified every tick via `pg_locks`. The runner dies → its session ends → Postgres frees the lock → another instance takes it on its next tick (≤30 s). SIGTERM releases it at once. Works with or without Redis. Each tick, in order:
1. end expired auctions → orders + notifications
2. activate scheduled auctions
3. expire unpaid orders (missed payment → second-chance offer)
4. ending-soon alerts (1 h, 15 m)
5. unpaid-order reminders (12 h, 2 h)
6. expire second-chance offers
7. auto-confirm deliveries (48 h)
8. saved-search matches
9. store-follower alerts
10. confirm-delivery reminders
11. seller payout run (6 pm Lagos)
12. lift expired account restrictions

Steps 1, 2 and 4 pause during maintenance. Step 11 is also safe on its own across instances (`pg_advisory_xact_lock` + `FOR UPDATE`; the `running` flag only stops overlap inside one process).

Auto-bid resolution (`services/buyer/autobid.service.ts`, after every bid; skipped when the auction has no active auto-bid) runs per auction under a short Postgres advisory lock (`(724101, hash(auctionId))`, same lock session, polled with `pg_try_advisory_lock`, gives up after 15 s) plus an in-process queue, so two instances never answer the same bid at once. Every auto-bid still goes through `placeBid` (`lockAuction` first).

### Data (`prisma/schema.prisma`)
Money is `Decimal(15,2)` naira; timestamps are `TIMESTAMP(6)` without time zone (UTC wall-clock). Prisma migrations in `prisma/migrations` are canonical (`pnpm db:migrate`, Render `preDeployCommand`).

| Domain | Models |
| --- | --- |
| Users & auth | User, SocialAccount, RefreshToken, UserVerification (codes, challenges, reauth tokens; `attempts` counts guesses), TrustedDevice, UserAddress, PushToken |
| Listings & auctions | GadgetCategory, Gadget, DeviceModel, Auction, Bid, AutoBid, Watch, SavedSearch, AuctionViewDay, ListingReport |
| Wallet | Wallet, WalletTransaction (ledger), BidHold, PaymentTransaction, SavedCard, IdempotencyKey (money POST retries, 24 h) |
| Orders & payouts | Order, OrderEvent (trigger-written), MissedPayment, SellerPayout, SellerCharge, Rating |
| Cases | Dispute, DisputeMessage, DisputeReturn |
| Sellers | SellerApplication, StoreStaff, Follow |
| Admin | AuditLog, UserRiskFlag, AccountRestriction, UserNote, AdminRole, AdminInvite, TwoFactorBackupCode |
| App | AppSetting (singleton), MaintenanceWindow |
| Support & privacy | SupportThread, SupportMessage, Notification, DataRequest, HelpFeedback |

### External services
| Service | Where |
| --- | --- |
| Paystack (cards, bank transfer, USSD, transfers, refunds, bank resolve) | `services/payment/paystack.service.ts`, `api/controllers/webhook.controller.ts` |
| Monnify (wallet funding; secondary) | `services/payment/monnify.service.ts` |
| Cloudinary (images, private docs) | `services/media/cloudinary.service.ts`, `services/seller/privateFiles.service.ts` (local disk fallback) |
| Resend (email) | `services/notification/email.service.ts` (sending) + `services/notification/emails/` (one layout, every template; `alerts.ts` picks the email for an in-app alert; previews: `pnpm --filter @gadget-bidding/backend email:preview`). Email buttons go to `GET /open/<path>` and bid alerts unsubscribe at `/email/unsubscribe` (`api/controllers/emailLinks.controller.ts`). |
| Termii (SMS) | `services/notification/sms.service.ts` |
| Expo push (no FCM direct) | `services/notification/push.service.ts` |
| Device lookup (off by default) | `services/gadget/deviceLookup.service.ts` |

## Mobile (`packages/mobile`)

- **Config:** real `app.json` / `eas.json` are in `packages/mobile/` (scheme `gadgetbid`, bundle/package `com.gadgetbid.app`, new architecture on). Profiles: `development` (dev client), `preview` (internal APK), `production` (sets `EXPO_PUBLIC_API_URL`/`SOCKET_URL`). `expo-updates` is configured but not called. Native folders are generated; plugin `plugins/withIosSceneLifecycle.js`.
- **Entry:** `index.ts` → `initSentry()` → `App.tsx` (fonts, `AppGates`, `OfflineOverlay`, `Sentry.wrap`).
- **Navigation (`src/navigation`):** `RootNavigator` runs `checkAuth()` then picks: `AuthNavigator` (signed out) · `SellerNavigator` (tabs Home/Listings/Orders/Payouts/Store; role staff gets it too, without Payouts and with owner-only rows greyed via `useIsStoreStaff`) · `BuyerNavigator` (tabs Home/Explore/Watchlist/Bids/Profile, ~60 stack screens). Buyer vs seller mode is chosen at sign-in (`interfaceType`, stored in SecureStore); switching = sign out and back in. Deep links: `gadgetbid://wallet/verify`, `gadgetbid://auction/:id`; push taps route via `navigationRef`.
- **State (`src/store`, zustand):** `authStore`, `auctionStore` (+ socket room join), `walletStore`, `watchStore`, `sellerDashboardStore`, `appGateStore` (update/maintenance gates), `networkStore` (offline), `toastStore`, `errorLogStore`.
- **API (`src/services/api.ts`, axios, 30 s):** money POSTs go through `postOnce` (`src/services/idempotency.ts`: `Idempotency-Key`, reused while a try's outcome is unknown); adds `X-App-Version` + Bearer; on 401 refreshes once with a queue, else signs out; maps body codes `MAINTENANCE` / `APP_UPDATE_REQUIRED` to full-screen gates; tracks online/offline. Base URL from `src/constants/config.ts` (`EXPO_PUBLIC_API_HOST` in dev, `EXPO_PUBLIC_API_URL` in prod).
- **Socket (`src/services/socket.service.ts`):** websocket only, token auth, reconnects with a fresh token.
- **Screens:** `screens/auth`, `screens/buyer/*` (grouped files: AuctionFlow, Checkout, Pay, Orders, Case, Help, Legal, Account, Address, Gate, State), `screens/sell/*` (tabs, listing wizard, onboarding, store, money, case, paused, staff, hub, manage), plus older single-purpose folders.
- **UI kit:** `components/glass` (blur surfaces, `GlassScreen`, `GlassKeyboardView`, `GlassTabBar`), `components/motion` (tokens, BottomSheet), `components/states`. Tokens in `src/constants/theme.ts`; Satoshi fonts in `assets/fonts`.

## Admin dashboard (`packages/admin-dashboard`)

- `src/App.tsx` — lazy routes; `/login`, `/forgot-password`, `/invite/:token` public; everything else in `Guard` (`RequireAdmin` + `AccessProvider` + `AdminShell`, plus `RequireArea` for role-gated pages). Sidebar map: `src/lib/nav.ts` (each item has an `area`; `lib/access.tsx` hides what the role can't open).
- Areas: Main (overview, notifications, tasks) · People (buyers, sellers, suspended, admins) · Queues (seller KYB `/sellers/applications`, listing review `/gadgets`, hub `/backoffice`, disputes, support) · Commerce (auctions, orders, payments, payouts) · Config (reports, rules + app versions/maintenance, device models, audit) · Settings (`/settings/team`, `/settings/team/:id`, `/settings/invite`, `/settings/roles`, `/settings/account`).
- `src/api.ts` — fetch client, `ApiError(status, code, data)`, net-state tracking, session in localStorage (`gb_admin_*`), single-flight refresh, `ACCOUNT_PAUSED` → `/login?paused=1`.
- `src/lib/socket.ts` — one socket for live counts, bids, notifications, orders, support.
- Dev: Vite proxies `/api`, `/uploads`, `/socket.io` to `:3000`. Prod: Vercel with SPA rewrite (`vercel.json`).

## Web (`packages/web`)
Astro static: `src/pages/index.astro`, `privacy/`, `terms/`, `404`. Sections in `src/components/*.astro`, static demo data in `src/data/` (no API calls). `public/.well-known/assetlinks.json` for Android App Links. Design source = the user's pasted landing design, not the app design guide.

## Shared (`packages/shared/src`)
`types/` (API, socket payloads, constants like `BID_COMMITMENT_AMOUNT`, `BID_PAYMENT_DEADLINE_HOURS`), `roles.ts`, `deviceProfiles.ts` (listing flow contract), `gadgetSpecs.ts`, `mediaUrl.ts`, `sellerPolicy.ts` (fee tiers, `SELLER_POLICY`). Backend and mobile import the built `dist/`; admin maps to `src/` directly.

## Structural limits to know
More than one backend instance needs `REDIS_URL` (socket events and rate limits across instances; ROADMAP #14). The job runner and auto-bid lock use Postgres, so they're single-runner with or without Redis. Still per instance (minor): listing view de-duplication (`recentViews`, 30 min), the payout statement email gap (1/min), the 5 s app-config cache. Each instance uses DB_POOL_MAX + 2 Postgres connections. Two-instance proof: `pnpm --filter @gadget-bidding/backend test:multi-instance` (`src/scripts/multi-instance-proof.ts`). Tests: backend jest + payment E2E harness (see DECISIONS › Platform). See [BUGS.md](BUGS.md) › Open.
