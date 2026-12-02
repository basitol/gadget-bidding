# Gadgets Bidding

Auction marketplace for gadgets in Lagos. Verified sellers list, buyers bid in naira, and the platform holds the money, checks every item at its hub, delivers it, and pays the seller after the buyer confirms.

**Start here:** [`docs/ai/MENTAL-MODEL.md`](docs/ai/MENTAL-MODEL.md) (plain-English overview), [`docs/ai/ARCHITECTURE.md`](docs/ai/ARCHITECTURE.md) (stack map), [`docs/ai/FLOW.md`](docs/ai/FLOW.md) (bidding, payment, escrow, payouts).

## Packages

| Package | What | Stack |
| --- | --- | --- |
| `packages/backend` | API, websockets, background job | Node, Express, TypeScript, Prisma 7, PostgreSQL, socket.io |
| `packages/mobile` | Buyer, seller and store-staff app | Expo SDK 54, React Native 0.81, zustand |
| `packages/admin-dashboard` | Team back office | Vite, React 18, Tailwind 4, shadcn |
| `packages/web` | Public landing site | Astro 6 (static) |
| `packages/shared` | Types and rules shared by backend, mobile and admin | TypeScript |

Services: Paystack (payments, payouts), Cloudinary (images, private documents), Resend (email), Termii (SMS), Expo (push). Hosting: Render (backend), Vercel (admin, web), EAS (mobile).

## Local setup

Prerequisites: Node 20, pnpm 10 (`packageManager` is pinned), PostgreSQL 14+. Redis is optional on one backend instance (leave `REDIS_URL` unset); set it before running two or more (socket events and rate limits across instances, ROADMAP #14).

```bash
pnpm install
```

```bash
cp packages/backend/.env.example packages/backend/.env
```

Set at least `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET` and a Paystack **test** key. Every variable is explained in [`docs/ai/ENV.md`](docs/ai/ENV.md).

```bash
createdb gadget_bidding
```

```bash
cd packages/backend && pnpm db:migrate && pnpm prisma:generate
```

Prisma migrations in `packages/backend/prisma/migrations` are the only schema source. `src/database/schema.sql` is legacy; don't use it.

```bash
pnpm create-admin
```

## Run

```bash
pnpm dev:backend
```

```bash
pnpm dev:admin
```

```bash
pnpm dev:mobile
```

On a physical phone, set `EXPO_PUBLIC_API_HOST` in `packages/mobile/.env` to your computer's LAN IP. The app needs a development build on a real iPhone (Expo Go on the App Store is a newer SDK).

## Checks

```bash
pnpm -r type-check
```

```bash
pnpm --filter @gadget-bidding/backend lint
```

Database-backed tests (payments, bidding, payouts) run against a throwaway database whose name contains `_payment_e2e`:

```bash
createdb gadget_bidding_payment_e2e
```

```bash
cd packages/backend && PAYMENT_E2E_DATABASE_URL="postgresql://localhost:5432/gadget_bidding_payment_e2e" pnpm test:payments:e2e
```

Full verification steps: [`docs/ai/CHECKLIST.md`](docs/ai/CHECKLIST.md).

## Deploy

- Backend: Render blueprint in `render.yaml` (runs `pnpm db:migrate` before each deploy).
- Admin dashboard and web: Vercel (`vercel.json` in each package).
- Mobile: EAS from `packages/mobile` (its `app.json` and `eas.json` are the real ones).

Release runbooks: `docs/launch-checklist.md`, `docs/testing-readiness.md`, `docs/production-env-audit.md`, `docs/db-readiness.md`, `docs/SECURITY.md`.

## Rules for contributors (people and AI)

- UI follows `docs/DESIGN_GUIDE.md` exactly (the landing page follows its own design).
- Read [`docs/ai/CONSTRAINTS.md`](docs/ai/CONSTRAINTS.md) before changing money, bidding, auth or privacy code.
- Ask before adding dependencies ([`docs/ai/DEPENDENCIES.md`](docs/ai/DEPENDENCIES.md)).

## License

Proprietary. All rights reserved.
