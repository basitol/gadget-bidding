/**
 * Live proof for ROADMAP #14 (multi-instance readiness): real backends (src/index.ts) on two
 * ports, one throwaway database, one Redis logical DB. Not part of CI (it takes ~4 minutes).
 *
 *   cd packages/backend
 *   MULTI_E2E_DATABASE_URL=postgresql://$(whoami)@localhost:5432/gadget_bidding_multi_e2e \
 *   MULTI_E2E_REDIS_URL=redis://localhost:6379/7 \
 *   pnpm test:multi-instance
 *
 * Optional: MULTI_E2E_PORTS=3200,3201 · MULTI_E2E_LOG_DIR=<dir for the instances' logs>.
 *
 * Phases:
 *  1. Two instances WITH Redis: socket events cross instances (auction room, user room, saved
 *     notification), admins get each order update once, one shared rate limit, auto-bids set at
 *     the same moment through both resolve correctly, exactly one instance runs the job tick,
 *     and the job moves to the other instance when the runner is killed (SIGKILL) or stopped
 *     (SIGTERM).
 *  2. One instance WITHOUT Redis: everything works as before (local events, in-memory limit,
 *     the job runs), and nothing touches Redis.
 *  3. Two instances WITHOUT Redis (why REDIS_URL is needed): the job still runs on exactly one
 *     (Postgres lock), but events and rate limits stay per instance.
 *
 * Safety: dummy keys only, every SMS/email/push/payment key blank (set before config loads, so
 * a packages/backend/.env can't fill them), test users are @example.com, Paystack is never
 * called (no payment endpoint is hit). Refuses a database without `_multi_e2e` in its name and a
 * Redis URL without an explicit non-zero DB number.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { ChildProcess, spawn } from 'child_process';
import { createRequire } from 'module';

const BACKEND = path.resolve(__dirname, '../..');
const REPO = path.resolve(BACKEND, '../..');

const databaseUrl = process.env.MULTI_E2E_DATABASE_URL || '';
const redisUrl = process.env.MULTI_E2E_REDIS_URL || '';
const [PORT_A, PORT_B] = (process.env.MULTI_E2E_PORTS || '3200,3201').split(',').map(Number);
const LOG_DIR = process.env.MULTI_E2E_LOG_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'gb-multi-e2e-'));

const fail = (message: string): never => {
  console.error(`Refusing: ${message}`);
  process.exit(2);
};
if (!databaseUrl.includes('_multi_e2e')) fail('MULTI_E2E_DATABASE_URL must point to a throwaway database containing _multi_e2e');
if (!/^rediss?:\/\/[^/]+\/([1-9]\d*)$/.test(redisUrl)) fail('MULTI_E2E_REDIS_URL must name a non-zero Redis DB, e.g. redis://localhost:6379/7');

/** Every instance (and this script) runs with exactly these; nothing can text, email or charge. */
const SAFE_ENV: Record<string, string> = {
  APP_ENV: 'development',
  NODE_ENV: 'development',
  JWT_SECRET: 'multi-e2e-dummy-jwt-secret-not-a-real-secret-0000000000',
  JWT_REFRESH_SECRET: 'multi-e2e-dummy-refresh-secret-not-a-real-secret-111111',
  PAYSTACK_SECRET_KEY: 'sk_test_multi_e2e_dummy',
  PAYSTACK_PUBLIC_KEY: 'pk_test_multi_e2e_dummy',
  RESEND_API_KEY: '',
  TERMII_API_KEY: '',
  EXPO_ACCESS_TOKEN: '',
  PUSH_NOTIFICATIONS_DISABLED: 'true',
  SELLER_PAYOUTS_LIVE: 'false',
  MONNIFY_API_KEY: '',
  MONNIFY_SECRET_KEY: '',
  CLOUDINARY_CLOUD_NAME: '',
  CLOUDINARY_API_KEY: '',
  CLOUDINARY_API_SECRET: '',
  GOOGLE_CLIENT_IDS: '',
  APPLE_CLIENT_IDS: '',
  TWO_FACTOR_KEY: '',
  DEVICE_LOOKUP_PROVIDER: '',
  DATABASE_URL: databaseUrl,
  REDIS_URL: '',
};
// Before any app module loads config (dotenv never overrides a variable that is already set).
Object.assign(process.env, SAFE_ENV);

/* ------------------------------------------------------------------ helpers */

type Check = { name: string; ok: boolean; evidence: string };
const results: Check[] = [];
const check = (name: string, ok: boolean, evidence: string) => {
  results.push({ name, ok, evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${evidence}`);
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async <T>(probe: () => Promise<T | undefined | null | false>, timeoutMs: number, everyMs = 250) => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      // not yet
    }
    if (Date.now() > until) return undefined;
    await sleep(everyMs);
  }
};

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const stripAnsi = (s: string) => s.replace(ANSI_COLOUR, '');

type Instance = {
  name: string;
  port: number;
  base: string;
  logFile: string;
  proc: ChildProcess;
  exited: Promise<number | null>;
  log: () => string;
};
const running = new Set<Instance>();

const startInstance = async (name: string, port: number, withRedis: boolean): Promise<Instance> => {
  const logFile = path.join(LOG_DIR, `${name}-${port}-${Date.now()}.log`);
  const out = fs.openSync(logFile, 'a');
  const env = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    ...SAFE_ENV,
    PORT: String(port),
    REDIS_URL: withRedis ? redisUrl : '',
    // Debug: the per-tick "running" / "skipped" lines are the job-runner evidence.
    LOG_LEVEL: 'debug',
  };
  const proc = spawn(path.join(BACKEND, 'node_modules/.bin/ts-node'), ['--transpile-only', 'src/index.ts'], {
    cwd: BACKEND,
    env,
    stdio: ['ignore', out, out],
  });
  const exited = new Promise<number | null>(resolve => proc.on('exit', code => resolve(code)));
  const instance: Instance = {
    name,
    port,
    base: `http://127.0.0.1:${port}`,
    logFile,
    proc,
    exited,
    log: () => stripAnsi(fs.readFileSync(logFile, 'utf8')),
  };
  running.add(instance);
  void exited.then(() => running.delete(instance));
  const up = await waitFor(async () => (await fetch(`${instance.base}/healthz`)).ok, 90_000, 500);
  if (!up) throw new Error(`${name} on ${port} did not start; see ${logFile}`);
  return instance;
};

const stopInstance = async (i: Instance, signal: NodeJS.Signals = 'SIGTERM') => {
  if (i.proc.exitCode !== null || i.proc.signalCode !== null) return;
  i.proc.kill(signal);
  const done = await Promise.race([i.exited.then(() => true), sleep(10_000).then(() => false)]);
  if (!done) {
    i.proc.kill('SIGKILL');
    await i.exited;
  }
};

const health = async (i: Instance) => {
  const res = await fetch(`${i.base}/api/v1/health`);
  const body = (await res.json()) as { checks: Array<{ name: string; status: string }> };
  const of = (name: string) => body.checks.find(c => c.name === name)?.status;
  return { redis: of('redis'), job: of('job_runner'), database: of('database') };
};

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** The first tick's lock check runs while the server starts: give it a moment to settle. */
const settledJobs = async (instances: Instance[]) => {
  await waitFor(async () => (await Promise.all(instances.map(health))).some(h => h.job === 'running'), 10_000, 250);
  return Promise.all(instances.map(health));
};

/* ------------------------------------------------------ socket.io client */

// socket.io-client is a dependency of the admin dashboard and mobile app, not the backend: load
// the installed copy from the admin dashboard (no new dependency for a proof script).
type ClientSocket = {
  on(event: string, cb: (...args: any[]) => void): unknown;
  onAny(cb: (event: string, ...args: any[]) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
  disconnect(): unknown;
};
const ioClient = createRequire(path.join(REPO, 'packages/admin-dashboard/package.json'))('socket.io-client') as {
  io: (url: string, opts: Record<string, unknown>) => ClientSocket;
};

type Received = Array<{ event: string; data: any }>;
const connect = (i: Instance, token: string) =>
  new Promise<{ socket: ClientSocket; received: Received }>((resolve, reject) => {
    const socket = ioClient.io(i.base, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 5000 });
    const received: Received = [];
    socket.onAny((event, data) => received.push({ event, data }));
    socket.on('connect', () => resolve({ socket, received }));
    socket.on('connect_error', (err: Error) => reject(err));
  });
const waitEvent = (received: Received, event: string, match: (data: any) => boolean = () => true, timeoutMs = 4_000) =>
  waitFor(async () => received.find(r => r.event === event && match(r.data)), timeoutMs, 50);

/* ------------------------------------------------------------- the data */

const run = crypto.randomBytes(3).toString('hex');
let phoneSeq = Math.floor(Math.random() * 1e6) * 100;

const main = async () => {
  // Loaded after SAFE_ENV is in place.
  const { default: prisma, disconnectDatabase } = await import('../config/prisma');
  const { generateAccessToken } = await import('../utils/jwt');
  const { createClient } = await import('redis');
  const { Client } = await import('pg');
  const { JOB_RUNNER_KEY } = await import('../services/locks/advisoryLocks');

  const redis = createClient({ url: redisUrl });
  redis.on('error', () => undefined);
  await redis.connect();
  const pg = new Client({ connectionString: databaseUrl });
  await pg.connect();

  const createUser = async (role: 'bidder' | 'seller' | 'admin', balance = 0) => {
    phoneSeq += 1;
    const user = await prisma.user.create({
      data: {
        phoneNumber: `+23481${String(phoneSeq).padStart(8, '0').slice(-8)}`,
        email: `multi-e2e-${run}-${phoneSeq}@example.com`,
        fullName: `Multi E2E ${role} ${phoneSeq}`,
        passwordHash: 'not-a-real-hash',
        role,
        isVerified: true,
        isActive: true,
        wallet: { create: { balance, currency: 'NGN', isLocked: false } },
      },
    });
    const token = generateAccessToken({ user_id: user.id, phone_number: user.phoneNumber, role });
    return { id: user.id, token };
  };

  const seller = await createUser('seller');
  const category = await prisma.gadgetCategory.create({
    data: { name: `Multi E2E ${run}`, slug: `multi-e2e-${run}`, isActive: true },
  });
  const createAuction = async (label: string) => {
    const gadget = await prisma.gadget.create({
      data: {
        sellerId: seller.id,
        categoryId: category.id,
        title: `Multi E2E ${label} ${run}`,
        description: 'Multi-instance proof gadget',
        condition: 'excellent',
        images: ['https://example.com/gadget.jpg'],
        status: 'listed',
      },
    });
    const auction = await prisma.auction.create({
      data: {
        gadgetId: gadget.id,
        sellerId: seller.id,
        startingPrice: 10000,
        currentPrice: 10000,
        bidIncrement: 500,
        startTime: new Date(Date.now() - 60 * 60 * 1000),
        endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
        status: 'active',
        totalBids: 0,
      },
    });
    return auction.id;
  };

  const api = async (i: Instance, method: string, urlPath: string, token?: string, body?: unknown) => {
    const res = await fetch(`${i.base}/api/v1${urlPath}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, remaining: res.headers.get('ratelimit-remaining') };
  };

  const LIMIT_SCOPE_KEYS = 'gb:development:rl:seller_account_check:*';
  /**
   * Fresh counts for every limiter (keys from an earlier run live up to 15 min; the global
   * limiter's one counter per IP includes this script's health polling, and POSTs are refused
   * past the write limit). Only this environment's rate-limit keys in the proof's Redis DB.
   */
  const clearLimitKeys = async () => {
    for await (const key of redis.scanIterator({ MATCH: 'gb:development:rl:*' })) await redis.del(key);
  };
  const limitKeys = async () => {
    const out: Array<[string, string | null]> = [];
    for await (const key of redis.scanIterator({ MATCH: LIMIT_SCOPE_KEYS })) out.push([key, await redis.get(key)]);
    return out;
  };
  /** 31 unauthenticated look-ups (limit 30 per 15 min, counted before auth): who answers what. */
  const hitLimit = async (targets: Instance[]) => {
    const statuses: number[] = [];
    const remaining: string[] = [];
    for (let n = 0; n < 31; n++) {
      const r = await api(targets[n % targets.length], 'GET', '/seller/payout-account/check?bank_code=058&account_number=0123456789');
      statuses.push(r.status);
      remaining.push(`${targets[n % targets.length].name}:${r.remaining ?? '-'}`);
    }
    return { statuses, remaining };
  };

  const jobLockHolder = async () => {
    const r = await pg.query(
      `SELECT a.application_name FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
         AND l.classid = ($1::int4)::oid AND l.objid = ($2::int4)::oid`,
      [JOB_RUNNER_KEY[0], JOB_RUNNER_KEY[1]]
    );
    return r.rows.map(row => String(row.application_name));
  };

  const cleanup: ClientSocket[] = [];
  try {
    /* ============================================ Phase 1: two instances WITH Redis */
    console.log(`\n== Phase 1: two instances with Redis (${redisUrl}) on ${PORT_A} and ${PORT_B}; logs in ${LOG_DIR}\n`);
    await clearLimitKeys();
    const A = await startInstance('A', PORT_A, true);
    const B = await startInstance('B', PORT_B, true);
    const phaseStart = Date.now();

    const [ha, hb] = await settledJobs([A, B]);
    check(
      'Both instances use Redis and exactly one runs the job',
      ha.redis === 'ok' && hb.redis === 'ok' && [ha.job, hb.job].filter(j => j === 'running').length === 1,
      `A: redis=${ha.redis} job_runner=${ha.job} · B: redis=${hb.redis} job_runner=${hb.job} · lock held by ${(await jobLockHolder()).join(', ')}`
    );
    check(
      'Both instances attached the Socket.io Redis adapter',
      [A, B].every(i => i.log().includes('Socket.io Redis adapter on')),
      'log line "Socket.io Redis adapter on: events reach sockets on every instance" in A and B'
    );

    // (1) Socket events across instances.
    const bidder1 = await createUser('bidder', 50_000);
    const bidder2 = await createUser('bidder', 50_000);
    const admin = await createUser('admin');
    const auctionId = await createAuction('sockets');

    const watcher = await connect(A, bidder1.token); // bidder1's phone, connected to A
    const adminSocket = await connect(A, admin.token); // the dashboard, connected to A
    cleanup.push(watcher.socket, adminSocket.socket);
    watcher.socket.emit('auction:join', auctionId);
    await waitEvent(watcher.received, 'auction:state');

    const first = await api(A, 'POST', '/bids', bidder1.token, { auction_id: auctionId, amount: 10500 });
    const second = await api(B, 'POST', '/bids', bidder2.token, { auction_id: auctionId, amount: 11000 });
    const placed = await waitEvent(watcher.received, 'bid:placed', d => Number(d?.amount) === 11000);
    const outbid = await waitEvent(watcher.received, 'bid:outbid', d => d?.auctionId === auctionId);
    const notified = await waitEvent(watcher.received, 'notification', d => d?.type === 'outbid' || /outbid/i.test(JSON.stringify(d)));
    check(
      'Auction-room event: a bid placed through B reaches a socket on A',
      first.status === 201 && second.status === 201 && !!placed,
      `POST /bids on A → ${first.status}, on B → ${second.status}; socket on A got bid:placed amount=${placed ? placed.data.amount : 'none'}`
    );
    check(
      'User-targeted events: B outbids the user whose socket is on A',
      !!outbid && !!notified,
      `socket on A got bid:outbid (${outbid ? outbid.data.newHighestBid : 'none'}) and notification (${notified ? 'yes' : 'none'}) for user:${bidder1.id.slice(0, 8)}…`
    );

    // Order updates: every instance LISTENs, so each must tell only its own admins.
    await pg.query(`SELECT pg_notify('order_updated', $1)`, [crypto.randomUUID()]);
    await sleep(1_500);
    const orderEvents = adminSocket.received.filter(r => r.event === 'order:updated').length;
    check(
      "Admins get each order update once (not once per instance)",
      orderEvents === 1,
      `admin socket on A received order:updated ×${orderEvents} for one pg_notify (2 instances listening)`
    );

    // (2) One rate limit across instances.
    await clearLimitKeys();
    const shared = await hitLimit([A, B]);
    const keys = await limitKeys();
    check(
      'Rate limit is shared: 31 look-ups alternating A/B hit one limit of 30',
      shared.statuses.slice(0, 30).every(s => s === 401) && shared.statuses[30] === 429,
      `statuses: 30×${shared.statuses[0]} then ${shared.statuses[30]} · RateLimit-Remaining ${shared.remaining.slice(0, 6).join(' ')} … ${shared.remaining.slice(-2).join(' ')} · Redis ${keys.map(([k, v]) => `${k}=${v}`).join(', ')}`
    );

    // (3) Auto-bids set at the same moment through both instances.
    const autoRounds = 5;
    const outcomes: string[] = [];
    let autoOk = true;
    const autoAuctions = await Promise.all(Array.from({ length: autoRounds }, (_, n) => createAuction(`auto-${n}`)));
    await Promise.all(
      autoAuctions.map((id, n) => {
        const [high, low] = n % 2 ? [B, A] : [A, B];
        return Promise.all([
          api(high, 'PUT', `/me/auto-bids/${id}`, bidder1.token, { max_amount: 20000 }),
          api(low, 'PUT', `/me/auto-bids/${id}`, bidder2.token, { max_amount: 15000 }),
        ]);
      })
    );
    for (const id of autoAuctions) {
      const auction = await prisma.auction.findUniqueOrThrow({ where: { id } });
      const leader = await prisma.bid.findFirst({ where: { auctionId: id, isWinning: true } });
      const autos = await prisma.autoBid.findMany({ where: { auctionId: id } });
      const b1 = autos.find(a => a.userId === bidder1.id);
      const b2 = autos.find(a => a.userId === bidder2.id);
      const ok =
        Number(auction.currentPrice) === 15500 && leader?.bidderId === bidder1.id && b1?.isActive === true && b2?.isActive === false;
      autoOk &&= ok;
      outcomes.push(`₦${Number(auction.currentPrice)} lead=${leader?.bidderId === bidder1.id ? 'b1' : 'other'} b1=${b1?.isActive ? 'on' : 'off'} b2=${b2?.isActive ? 'on' : 'off'}`);
    }
    const stopped = await prisma.notification.count({ where: { userId: bidder1.id, title: 'Auto-bid stopped' } });
    check(
      'Auto-bids set at once through A and B resolve correctly (one resolution per auction at a time)',
      autoOk && stopped === 0,
      `${autoRounds} auctions, b1 max ₦20,000 vs b2 max ₦15,000 set simultaneously on different instances: ${outcomes.join(' | ')}; wrongly stopped auto-bids: ${stopped}`
    );

    // (4) Exactly one instance runs the job tick.
    const waitTicks = Math.max(0, phaseStart + 65_000 - Date.now());
    console.log(`      (waiting ${Math.round(waitTicks / 1000)} s for job ticks)`);
    await sleep(waitTicks);
    const ticks = (i: Instance) => ({
      ran: count(i.log(), 'Auction job: tick running on this instance'),
      skipped: count(i.log(), 'Auction job: tick skipped, another instance runs the job'),
    });
    const [ta, tb] = [ticks(A), ticks(B)];
    const leader = ta.ran > 0 ? A : B;
    const follower = leader === A ? B : A;
    check(
      'Job tick runs on exactly one instance',
      (ta.ran === 0) !== (tb.ran === 0) && ticks(leader).ran >= 2 && ticks(follower).skipped >= 2,
      `over ~65 s: A ran ${ta.ran} / skipped ${ta.skipped}; B ran ${tb.ran} / skipped ${tb.skipped}`
    );

    // (5) Kill the runner: the other takes over.
    const killedAt = Date.now();
    await stopInstance(leader, 'SIGKILL');
    const tookOver = await waitFor(async () => (await health(follower)).job === 'running', 45_000, 500);
    const handover = Math.round((Date.now() - killedAt) / 1000);
    check(
      `Runner killed (SIGKILL ${leader.name}): ${follower.name} takes over`,
      !!tookOver && follower.log().includes('Job runner: this instance runs the background job'),
      `${follower.name} job_runner=running ${handover} s after the kill (tick every 30 s) · lock held by ${(await jobLockHolder()).join(', ')}`
    );

    const restarted = await startInstance(`${leader.name}2`, leader.port, true);
    await sleep(1_000);
    const hr = await health(restarted);
    check(
      'The restarted instance stands by',
      hr.job === 'standby' && restarted.log().includes('another instance runs the background job; this one stands by'),
      `${restarted.name}: job_runner=${hr.job}`
    );

    const stoppedAt = Date.now();
    await stopInstance(follower, 'SIGTERM');
    const tookOver2 = await waitFor(async () => (await health(restarted)).job === 'running', 45_000, 500);
    check(
      `Runner stopped (SIGTERM ${follower.name}): it hands the job lock over`,
      !!tookOver2 && follower.log().includes('Job runner: released the job lock'),
      `${follower.name} logged "released the job lock"; ${restarted.name} job_runner=running ${Math.round((Date.now() - stoppedAt) / 1000)} s later`
    );

    cleanup.splice(0).forEach(s => s.disconnect());
    await stopInstance(restarted);

    /* ===================================== Phase 2: one instance WITHOUT Redis */
    console.log(`\n== Phase 2: one instance without REDIS_URL on ${PORT_A}\n`);
    await clearLimitKeys();
    const solo = await startInstance('solo', PORT_A, false);
    const [hs] = await settledJobs([solo]);
    check(
      'No REDIS_URL: Redis disabled, the job runs, no adapter',
      hs.redis === 'disabled' && hs.job === 'running' && solo.log().includes('Redis disabled (REDIS_URL not set)') && !solo.log().includes('Redis adapter on'),
      `redis=${hs.redis} job_runner=${hs.job}`
    );
    const soloAuction = await createAuction('solo');
    const w = await connect(solo, bidder1.token);
    const soloAdmin = await connect(solo, admin.token);
    cleanup.push(w.socket, soloAdmin.socket);
    w.socket.emit('auction:join', soloAuction);
    await waitEvent(w.received, 'auction:state');
    await api(solo, 'POST', '/bids', bidder1.token, { auction_id: soloAuction, amount: 10500 });
    await api(solo, 'POST', '/bids', bidder2.token, { auction_id: soloAuction, amount: 11000 });
    const sp = await waitEvent(w.received, 'bid:placed', d => Number(d?.amount) === 11000);
    const so = await waitEvent(w.received, 'bid:outbid', d => d?.auctionId === soloAuction);
    await pg.query(`SELECT pg_notify('order_updated', $1)`, [crypto.randomUUID()]);
    await sleep(1_000);
    const soloOrders = soloAdmin.received.filter(r => r.event === 'order:updated').length;
    check(
      'No REDIS_URL: room and user events work on the one instance',
      !!sp && !!so && soloOrders === 1,
      `bid:placed ${sp ? 'yes' : 'no'}, bid:outbid ${so ? 'yes' : 'no'}, order:updated ×${soloOrders}`
    );
    const solos = await hitLimit([solo]);
    check(
      'No REDIS_URL: in-memory rate limit as before, nothing written to Redis',
      solos.statuses.slice(0, 30).every(s => s === 401) && solos.statuses[30] === 429 && (await limitKeys()).length === 0,
      `30×${solos.statuses[0]} then ${solos.statuses[30]}; Redis keys for the limiter: ${(await limitKeys()).length}`
    );
    cleanup.splice(0).forEach(s => s.disconnect());
    await stopInstance(solo);

    /* ================================ Phase 3: two instances WITHOUT Redis */
    console.log(`\n== Phase 3: two instances without REDIS_URL (why it's needed)\n`);
    const C = await startInstance('C', PORT_A, false);
    const D = await startInstance('D', PORT_B, false);
    const [hc, hd] = await settledJobs([C, D]);
    check(
      'Without Redis the job still runs on exactly one instance (Postgres lock)',
      [hc.job, hd.job].filter(j => j === 'running').length === 1,
      `C job_runner=${hc.job} · D job_runner=${hd.job}`
    );
    const noRedisAuction = await createAuction('no-redis');
    const wc = await connect(C, bidder1.token);
    cleanup.push(wc.socket);
    wc.socket.emit('auction:join', noRedisAuction);
    await waitEvent(wc.received, 'auction:state');
    await api(C, 'POST', '/bids', bidder1.token, { auction_id: noRedisAuction, amount: 10500 });
    await api(D, 'POST', '/bids', bidder2.token, { auction_id: noRedisAuction, amount: 11000 });
    const crossed = await waitEvent(wc.received, 'bid:placed', d => Number(d?.amount) === 11000, 2_000);
    const pair = await hitLimit([C, D]);
    check(
      'Without Redis, events and rate limits stay per instance (expected; hence the startup warning)',
      !crossed && pair.statuses.every(s => s === 401),
      `socket on C got the bid made through D: ${crossed ? 'yes' : 'no'}; 31 look-ups alternating C/D: ${pair.statuses.filter(s => s === 429).length} limited`
    );
    cleanup.splice(0).forEach(s => s.disconnect());
    await Promise.all([stopInstance(C), stopInstance(D)]);
  } finally {
    cleanup.forEach(s => s.disconnect());
    await Promise.all([...running].map(i => stopInstance(i, 'SIGKILL')));
    await redis.quit().catch(() => undefined);
    await pg.end().catch(() => undefined);
    await disconnectDatabase().catch(() => undefined);
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed. Instance logs: ${LOG_DIR}`);
  process.exit(failed.length ? 1 : 0);
};

main().catch(async err => {
  console.error('Multi-instance proof crashed:', err);
  await Promise.all([...running].map(i => stopInstance(i, 'SIGKILL')));
  process.exit(1);
});
