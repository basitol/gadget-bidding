import os from 'os';
import { Client } from 'pg';
import config from '../../config';
import logger from '../../utils/logger';

/**
 * Postgres advisory locks shared by every backend instance (ROADMAP #14). They work with or
 * without Redis.
 *
 * - The job runner (jobs/jobRunner.ts) holds one session lock for as long as it lives: only that
 *   instance runs the 30 s tick. If it dies, Postgres ends its session, the lock goes with it,
 *   and another instance takes it on its next tick.
 * - Auto-bid resolution takes a short lock per auction, so two instances can't answer the same
 *   bid at once.
 *
 * A session lock belongs to one connection, so these live on ONE dedicated connection per
 * instance, outside the shared pool (config/database.ts): a lock must not be lost when the pool
 * recycles a connection, and holding pool connections while the locked work needs more of them
 * could starve it. Per instance: DB_POOL_MAX + 1 (order-update LISTEN) + 1 (this).
 */

/** What the locks need from a connection: a pg.Client in the app, a fake in tests. */
export interface LockConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  end(): Promise<void>;
}

/** Two-int key: (namespace, id). The payout run's single-number key can never collide with it. */
export type LockKey = readonly [number, number];

export interface HeldLock {
  release(): Promise<void>;
}

type Log = Pick<typeof logger, 'info' | 'warn'>;

const QUERY_TIMEOUT_MS = 5_000;

const describe = (err: unknown): string => {
  const e = err as NodeJS.ErrnoException | undefined;
  return e?.code || e?.message || (err === undefined ? 'connection ended' : String(err));
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lock query timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * One dedicated Postgres session for advisory locks. Opened on first use and again after it
 * drops; every lock it held is gone once it drops (listeners registered with onLost hear it).
 */
export class LockSession {
  private conn: LockConnection | null = null;
  private opening: Promise<LockConnection> | null = null;
  private readonly lostListeners = new Set<() => void>();
  private closed = false;
  private unreachable = false;

  constructor(
    private readonly opts: {
      connect: () => Promise<LockConnection>;
      log: Log;
      queryTimeoutMs?: number;
    }
  ) {}

  /** Called whenever the session drops (all its locks are released by Postgres). */
  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  private connection(): Promise<LockConnection> {
    if (this.closed) return Promise.reject(new Error('lock session closed'));
    if (this.conn) return Promise.resolve(this.conn);
    if (!this.opening) {
      this.opening = this.opts.connect().then(
        c => {
          this.opening = null;
          if (this.closed) {
            c.end().catch(() => undefined);
            throw new Error('lock session closed');
          }
          c.on('error', err => this.drop(c, err));
          c.on('end', () => this.drop(c));
          this.conn = c;
          if (this.unreachable) {
            this.unreachable = false;
            this.opts.log.info('Postgres lock session reconnected');
          }
          return c;
        },
        err => {
          this.opening = null;
          if (!this.unreachable) {
            this.unreachable = true;
            this.opts.log.warn(`Postgres lock session unavailable (${describe(err)}); retrying on next use`);
          }
          throw err;
        }
      );
    }
    return this.opening;
  }

  private drop(c: LockConnection, reason?: unknown): void {
    if (this.conn !== c) return;
    this.conn = null;
    c.end().catch(() => undefined);
    if (!this.closed) this.opts.log.warn(`Postgres lock session dropped (${describe(reason)}); its locks are released`);
    for (const listener of [...this.lostListeners]) listener();
  }

  private async query(text: string, values: unknown[]): Promise<{ rows: any[]; conn: LockConnection }> {
    const c = await this.connection();
    try {
      const result = await withTimeout(c.query(text, values), this.opts.queryTimeoutMs ?? QUERY_TIMEOUT_MS);
      return { rows: result.rows, conn: c };
    } catch (err) {
      // Failed or timed out: what the session still holds is unknown, so end it (Postgres then
      // releases all of its locks) and start clean next time.
      this.drop(c, err);
      throw err;
    }
  }

  /** Take `key` if it's free (never waits). Null when another session holds it. Throws when Postgres can't be reached. */
  async tryLock(key: LockKey): Promise<HeldLock | null> {
    const { rows, conn } = await this.query('SELECT pg_try_advisory_lock($1::int4, $2::int4) AS ok', [key[0], key[1]]);
    if (rows[0]?.ok !== true) return null;
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        // The session it was taken on is gone: so is the lock.
        if (this.conn !== conn) return;
        await this.query('SELECT pg_advisory_unlock($1::int4, $2::int4)', [key[0], key[1]]).catch(() => undefined);
      },
    };
  }

  /** Whether this session still holds `key` (pg_locks shows the two ints as classid/objid). */
  async holds(key: LockKey): Promise<boolean> {
    if (!this.conn) return false;
    const { rows } = await this.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
           AND objsubid = 2 AND classid = ($1::int4)::oid AND objid = ($2::int4)::oid
       ) AS held`,
      [key[0], key[1]]
    );
    return rows[0]?.held === true;
  }

  /** Shutdown: end the session, which releases every lock it holds. */
  async close(): Promise<void> {
    this.closed = true;
    const c = this.conn;
    this.conn = null;
    if (c) await c.end().catch(() => undefined);
  }
}

/** Another instance held the lock for longer than we were willing to wait. */
export class LockBusyError extends Error {
  constructor(what: string, waitedMs: number) {
    super(`${what}: another instance held the lock for over ${Math.round(waitedMs / 1000)} s`);
    this.name = 'LockBusyError';
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run `fn` while holding `key`, waiting (polling, so the one session never blocks) while another
 * instance has it. If the lock session can't be opened at all, `fn` runs anyway: on one instance
 * nothing changes, and dropping the work would be worse than the rare race (the session logs
 * the outage). Gives up with LockBusyError after `waitMs`.
 */
export const withAdvisoryLock = async <T>(
  session: Pick<LockSession, 'tryLock'>,
  key: LockKey,
  fn: () => Promise<T>,
  opts: { what: string; waitMs?: number }
): Promise<T> => {
  const waitMs = opts.waitMs ?? 15_000;
  const deadline = Date.now() + waitMs;
  let delay = 20;
  let held: HeldLock | null;
  for (;;) {
    try {
      held = await session.tryLock(key);
    } catch {
      return fn();
    }
    if (held) break;
    if (Date.now() >= deadline) throw new LockBusyError(opts.what, waitMs);
    await sleep(delay);
    delay = Math.min(delay * 2, 250);
  }
  try {
    return await fn();
  } finally {
    await held.release().catch(() => undefined);
  }
};

/**
 * Leader election on one session lock (used by jobs/jobRunner.ts for the 30 s job). Call
 * `check()` at the start of each run: true means this instance holds the lock and runs it.
 */
export class JobLeader {
  private lock: HeldLock | null = null;
  private standbyLogged = false;

  constructor(
    private readonly session: Pick<LockSession, 'tryLock' | 'holds' | 'onLost'>,
    private readonly key: LockKey,
    private readonly log: Log
  ) {
    // The session dropped: Postgres has already released the lock.
    session.onLost(() => this.stepDown('its database session ended'));
  }

  /** True while this instance holds the job lock (as of the last check). */
  isLeader(): boolean {
    return this.lock !== null;
  }

  private stepDown(why: string): void {
    if (!this.lock) return;
    this.lock = null;
    this.standbyLogged = false;
    this.log.warn(`Job runner: this instance stopped running the job (${why}); another instance can take over`);
  }

  /**
   * Start of every tick: true when this instance should run it. Re-checks a held lock (a
   * silently dead session must not leave two runners), otherwise tries to take it. Never throws.
   */
  async check(): Promise<boolean> {
    try {
      if (this.lock) {
        if (await this.session.holds(this.key)) return true;
        this.stepDown('the lock is no longer held');
      }
      const lock = await this.session.tryLock(this.key);
      if (lock) {
        this.lock = lock;
        this.standbyLogged = false;
        this.log.info('Job runner: this instance runs the background job (holds the job lock)');
        return true;
      }
      if (!this.standbyLogged) {
        this.standbyLogged = true;
        this.log.info('Job runner: another instance runs the background job; this one stands by');
      }
      return false;
    } catch {
      // No lock session (the session logs why, once per outage): nobody here can prove it runs
      // the job, so skip until it's back.
      this.stepDown('its database session failed');
      return false;
    }
  }

  /** Shutdown: hand the job over now instead of when the session closes. */
  async release(): Promise<void> {
    const lock = this.lock;
    this.lock = null;
    if (!lock) return;
    await lock.release();
    this.log.info('Job runner: released the job lock');
  }
}

/** FNV-1a: a stable 32-bit int for an id (collisions only make two ids share a lock). */
export const hash32 = (value: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
};

/** Lock namespaces (first int of each key). */
const JOB_RUNNER_NAMESPACE = 724_100;
const AUTO_BID_NAMESPACE = 724_101;

export const JOB_RUNNER_KEY: LockKey = [JOB_RUNNER_NAMESPACE, 1];
export const autoBidLockKey = (auctionId: string): LockKey => [AUTO_BID_NAMESPACE, hash32(auctionId)];

const connectPg = async (): Promise<LockConnection> => {
  const client = new Client({
    connectionString: config.database.url,
    // Notice a dead link sooner, so a lost leader is detected and its lock freed quickly.
    keepAlive: true,
    connectionTimeoutMillis: config.database.poolAcquireTimeoutMs,
    // Shows which instance holds which lock in pg_stat_activity.
    application_name: `gadget-bidding locks ${os.hostname()} pid ${process.pid}`.slice(0, 63),
  });
  // An 'error' without a listener would crash the process; LockSession adds the real one.
  client.on('error', () => undefined);
  await client.connect();
  return client;
};

/** This instance's lock session (one connection, opened on first use). */
export const lockSession = new LockSession({ connect: connectPg, log: logger });
