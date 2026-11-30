# Handover

Living state of the work. **Read at the start of every session; update before you stop.** Keep it short — replace stale lines, don't append a diary. Long-term reasoning goes in [DECISIONS.md](DECISIONS.md); cross-session detail is also in Context Engine memory (`session_recall("<topic>")`).

_Last updated: 2026-11-29_

## Where things are

- **Branch:** `feat/buyer-app-revamp`. Pushed to `origin`: `c4d4e52` (admin roles, missed-payment fee, money/realtime fixes — one commit), then the landing responsive commit `cd95b42`; both merged into `main` (PRs basitol/gadget-bidding#2 and basitol/gadget-bidding#3). Other local branches: `feat/admin-dashboard-match-login`, `claude/keen-matsumoto-0998eb` (its useful commit was cherry-picked; treat as stale).
- **Uncommitted:** gopaddi-style landing rail, category story and phone cards (see "Just finished" below). `.claude/launch.json` has a `web` entry (port 4321) for the landing dev server.
- **Checks (2026-11-28, with the fixes):** `pnpm -r type-check` passes for all 5 packages; backend lint clean; payment E2E harness 15/15 on a throwaway DB; socket auth + `order:updated` checked with a real socket client. Local dev DB has every migration applied through `20261128210000_missed_payment_fee`. Not checked: the app on a device (fee screen, reconnect behaviour).

## In progress (another session)

Seller hub screens on mobile (`screens/sell/hub/*`, `services/sellerHub.service.ts`, admin `lib/hubApi.ts`, `BackofficePage`). Backend hub routes are wired. Check `git status` before editing these files.

## Just finished: gopaddi-style landing (uncommitted, 2026-11-29)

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

Open review findings are in BUGS.md › Open and ROADMAP #20–28. Auth findings (#20–22) sit in files another session is reworking (`auth.service`, `twoFactor`, `jwt`, `auth.middleware`).

## Gotchas for the next session

- Several sessions may share this checkout. `git status` before you start; leave files you didn't touch alone.
- Run Redis locally — the backend won't start without it.
- Running `pnpm type-check` in `packages/web` (it runs `astro sync`) while `astro dev` is up can leave the dev server on stale component CSS or a dead dep cache. If the landing looks wrong or won't load, restart the dev server (clear `packages/web/node_modules/.vite` if 504s persist). Edits to a component's `<style>` can also fail to reach the running dev server (the HTML updates, the CSS doesn't); restart it.
- Physical iPhone needs a dev build (Expo Go on device is SDK 58; the app is SDK 54).
- Paystack test mode: only 3 real bank-account resolves per day; test bank code `001` resolves anything.
- The local Termii key is live — dev code avoids sending SMS; keep it that way.
- Anything that changes an auction's price, end time or status must take `lockAuction(tx, id)` first.
