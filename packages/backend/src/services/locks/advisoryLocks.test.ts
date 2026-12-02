/**
 * Postgres advisory locks for more than one instance (ROADMAP #14): the lock session, the
 * per-auction auto-bid lock and the job runner's leader election, against a fake Postgres that
 * keeps session locks like the real one (re-entrant per session, released when the session
 * ends). The real database is exercised by the two-instance proof
 * (src/scripts/multi-instance-proof.ts).
 */

import { EventEmitter } from 'events';
import {
  JOB_RUNNER_KEY,
  JobLeader,
  LockBusyError,
  LockConnection,
  LockKey,
  LockSession,
  autoBidLockKey,
  hash32,
  withAdvisoryLock,
} from './advisoryLocks';

class FakePg {
  private nextPid = 1;
  /** "ns:id" → holder */
  readonly locks = new Map<string, { pid: number; count: number }>();
  down = false;
  hang = false;
  readonly connections: FakeConnection[] = [];

  async connect(): Promise<FakeConnection> {
    if (this.down) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    const c = new FakeConnection(this, this.nextPid++);
    this.connections.push(c);
    return c;
  }

  releaseAll(pid: number): void {
    for (const [key, holder] of this.locks) if (holder.pid === pid) this.locks.delete(key);
  }

  holder(key: LockKey): number | undefined {
    return this.locks.get(`${key[0]}:${key[1]}`)?.pid;
  }
}

class FakeConnection extends EventEmitter implements LockConnection {
  ended = false;
  queries = 0;

  constructor(
    private readonly server: FakePg,
    readonly pid: number
  ) {
    super();
  }

  async query(text: string, values: unknown[] = []): Promise<{ rows: any[] }> {
    if (this.ended) throw new Error('Client was closed and is not queryable');
    this.queries += 1;
    if (this.server.hang) return new Promise(() => undefined);
    const key = `${values[0]}:${values[1]}`;
    const held = this.server.locks.get(key);
    if (text.includes('pg_try_advisory_lock')) {
      if (!held) {
        this.server.locks.set(key, { pid: this.pid, count: 1 });
        return { rows: [{ ok: true }] };
      }
      if (held.pid === this.pid) {
        held.count += 1;
        return { rows: [{ ok: true }] };
      }
      return { rows: [{ ok: false }] };
    }
    if (text.includes('pg_advisory_unlock')) {
      if (held?.pid !== this.pid) return { rows: [{ pg_advisory_unlock: false }] };
      held.count -= 1;
      if (held.count === 0) this.server.locks.delete(key);
      return { rows: [{ pg_advisory_unlock: true }] };
    }
    if (text.includes('pg_locks')) return { rows: [{ held: held?.pid === this.pid }] };
    throw new Error(`FakePg: unexpected query ${text}`);
  }

  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.server.releaseAll(this.pid);
    this.emit('end');
  }

  /** The database ended this session (restart, network cut, pg_terminate_backend). */
  kill(): void {
    this.ended = true;
    this.server.releaseAll(this.pid);
    this.emit('error', new Error('Connection terminated unexpectedly'));
  }
}

const quietLog = () => ({ info: jest.fn(), warn: jest.fn() });

/** One backend instance's lock session. */
const instance = (pg: FakePg, log = quietLog(), queryTimeoutMs = 1_000) =>
  new LockSession({ connect: () => pg.connect(), log, queryTimeoutMs });

const KEY: LockKey = [724_101, 42];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('LockSession', () => {
  it('gives a lock to one session at a time and frees it on release', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    const b = instance(pg);

    const held = await a.tryLock(KEY);
    expect(held).not.toBeNull();
    expect(await b.tryLock(KEY)).toBeNull();
    expect(await a.holds(KEY)).toBe(true);
    expect(await b.holds(KEY)).toBe(false);

    await held!.release();
    await held!.release(); // twice is harmless
    expect(pg.locks.size).toBe(0);
    expect(await b.tryLock(KEY)).not.toBeNull();
  });

  it('uses one connection for all of its locks', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    await Promise.all([a.tryLock([1, 1]), a.tryLock([1, 2]), a.tryLock([1, 3])]);
    expect(pg.connections).toHaveLength(1);
  });

  it('when the session drops, its locks are gone, listeners hear it, and the next use reconnects', async () => {
    const pg = new FakePg();
    const log = quietLog();
    const a = instance(pg, log);
    const lost = jest.fn();
    a.onLost(lost);
    const held = await a.tryLock(KEY);

    pg.connections[0].kill();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(pg.locks.size).toBe(0);
    expect(log.warn.mock.calls[0][0]).toMatch(/lock session dropped .*its locks are released/);

    // A release for a lock from the old session must not touch the new one.
    const b = instance(pg);
    await b.tryLock(KEY);
    await held!.release();
    expect(pg.holder(KEY)).toBe(pg.connections[1].pid);

    expect(await a.tryLock([9, 9])).not.toBeNull();
    expect(pg.connections).toHaveLength(3);
  });

  it('a query that hangs ends the session instead of leaving its locks in doubt', async () => {
    const pg = new FakePg();
    const a = instance(pg, quietLog(), 30);
    const lost = jest.fn();
    a.onLost(lost);
    await a.tryLock(KEY);

    pg.hang = true;
    await expect(a.holds(KEY)).rejects.toThrow(/timed out/);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(pg.connections[0].ended).toBe(true);
    expect(pg.locks.size).toBe(0);
  });

  it('Postgres unreachable: throws, warns once per outage, and says when it is back', async () => {
    const pg = new FakePg();
    const log = quietLog();
    const a = instance(pg, log);
    pg.down = true;
    await expect(a.tryLock(KEY)).rejects.toThrow(/ECONNREFUSED/);
    await expect(a.tryLock(KEY)).rejects.toThrow(/ECONNREFUSED/);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toMatch(/lock session unavailable \(ECONNREFUSED\)/);

    pg.down = false;
    expect(await a.tryLock(KEY)).not.toBeNull();
    expect(log.info).toHaveBeenCalledWith('Postgres lock session reconnected');
  });

  it('close() ends the session, which releases everything', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    await a.tryLock(KEY);
    await a.close();
    expect(pg.locks.size).toBe(0);
    await expect(a.tryLock(KEY)).rejects.toThrow(/closed/);
  });
});

describe('withAdvisoryLock (auto-bid resolution)', () => {
  it('two instances on the same auction run one after the other', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    const b = instance(pg);
    const events: string[] = [];
    const work = (name: string) => async () => {
      events.push(`${name} start`);
      await sleep(60);
      events.push(`${name} end`);
      return name;
    };

    const key = autoBidLockKey('0b7c6a52-2f4e-4c1a-9a43-3d8f2d1e5a10');
    const first = withAdvisoryLock(a, key, work('A'), { what: 'test' });
    await sleep(5);
    const second = withAdvisoryLock(b, key, work('B'), { what: 'test' });
    expect(await Promise.all([first, second])).toEqual(['A', 'B']);
    expect(events).toEqual(['A start', 'A end', 'B start', 'B end']);
    expect(pg.locks.size).toBe(0);
  });

  it('different auctions do not wait for each other', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    const b = instance(pg);
    const events: string[] = [];
    const work = (name: string) => async () => {
      events.push(`${name} start`);
      await sleep(40);
      events.push(`${name} end`);
    };
    await Promise.all([
      withAdvisoryLock(a, autoBidLockKey('auction-1'), work('A'), { what: 'test' }),
      withAdvisoryLock(b, autoBidLockKey('auction-2'), work('B'), { what: 'test' }),
    ]);
    expect(events.slice(0, 2).sort()).toEqual(['A start', 'B start']);
  });

  it('releases the lock when the work throws', async () => {
    const pg = new FakePg();
    const a = instance(pg);
    await expect(
      withAdvisoryLock(a, KEY, async () => {
        throw new Error('placeBid failed');
      }, { what: 'test' })
    ).rejects.toThrow('placeBid failed');
    expect(pg.locks.size).toBe(0);
  });

  it('gives up with LockBusyError when another instance holds it too long, without running the work', async () => {
    const pg = new FakePg();
    const other = instance(pg);
    await other.tryLock(KEY);
    const work = jest.fn(async () => 'ran');
    await expect(withAdvisoryLock(instance(pg), KEY, work, { what: 'Auto-bids', waitMs: 80 })).rejects.toBeInstanceOf(
      LockBusyError
    );
    expect(work).not.toHaveBeenCalled();
  });

  it('still runs the work when the lock session cannot be opened (single-instance behaviour)', async () => {
    const pg = new FakePg();
    pg.down = true;
    const work = jest.fn(async () => 'ran');
    expect(await withAdvisoryLock(instance(pg), KEY, work, { what: 'test' })).toBe('ran');
  });

  it('auction keys are stable 32-bit ints in their own namespace', () => {
    const id = '0b7c6a52-2f4e-4c1a-9a43-3d8f2d1e5a10';
    expect(autoBidLockKey(id)).toEqual(autoBidLockKey(id));
    expect(autoBidLockKey(id)[0]).not.toBe(JOB_RUNNER_KEY[0]);
    const h = hash32(id);
    expect(Number.isInteger(h) && h >= -(2 ** 31) && h < 2 ** 31).toBe(true);
    expect(hash32('a')).not.toBe(hash32('b'));
  });
});

describe('JobLeader (one job runner)', () => {
  /** One backend instance: its own session and leader, like jobs/jobRunner.ts. */
  const server = (pg: FakePg, log = quietLog(), queryTimeoutMs = 1_000) => {
    const session = instance(pg, quietLog(), queryTimeoutMs);
    return { session, leader: new JobLeader(session, JOB_RUNNER_KEY, log), log };
  };
  const tick = (servers: Array<ReturnType<typeof server>>) => Promise.all(servers.map(s => s.leader.check()));

  it('exactly one of two instances runs each tick, and keeps running it', async () => {
    const pg = new FakePg();
    const a = server(pg);
    const b = server(pg);

    for (let i = 0; i < 5; i++) {
      expect(await a.leader.check()).toBe(true);
      expect(await b.leader.check()).toBe(false);
    }
    expect(a.leader.isLeader()).toBe(true);
    expect(b.leader.isLeader()).toBe(false);
    expect(a.log.info).toHaveBeenCalledWith('Job runner: this instance runs the background job (holds the job lock)');
    // "Stands by" is said once, not every tick.
    expect(b.log.info).toHaveBeenCalledTimes(1);
    expect(b.log.info.mock.calls[0][0]).toMatch(/another instance runs the background job; this one stands by/);
  });

  it('the leader dies: it steps down at once and the other instance takes over on its next tick', async () => {
    const pg = new FakePg();
    const a = server(pg);
    const b = server(pg);
    expect(await tick([a, b])).toEqual([true, false]);

    pg.connections[0].kill(); // a's database session ends (crash, network cut)
    expect(a.leader.isLeader()).toBe(false);
    expect(a.log.warn.mock.calls[0][0]).toMatch(/stopped running the job/);

    expect(await b.leader.check()).toBe(true);
    expect(await a.leader.check()).toBe(false); // a reconnects and finds b in charge
    expect(pg.holder(JOB_RUNNER_KEY)).toBe(pg.connections[1].pid);
  });

  it('shutdown hands the job over: release() frees the lock for the next tick elsewhere', async () => {
    const pg = new FakePg();
    const a = server(pg);
    const b = server(pg);
    await tick([a, b]);
    await a.leader.release();
    expect(a.leader.isLeader()).toBe(false);
    expect(await b.leader.check()).toBe(true);
  });

  it('a leader whose lock vanished without its session ending steps down and re-competes', async () => {
    const pg = new FakePg();
    const a = server(pg);
    const b = server(pg);
    await tick([a, b]);
    pg.locks.clear(); // e.g. pg_advisory_unlock_all() run by hand
    expect(await b.leader.check()).toBe(true);
    expect(await a.leader.check()).toBe(false);
    expect(a.log.warn.mock.calls[0][0]).toMatch(/the lock is no longer held/);
  });

  it('a leader that cannot reach Postgres stops running ticks instead of guessing', async () => {
    const pg = new FakePg();
    const a = server(pg, quietLog(), 30);
    expect(await a.leader.check()).toBe(true);
    pg.hang = true; // half-open connection: queries never answer
    expect(await a.leader.check()).toBe(false);
    expect(a.leader.isLeader()).toBe(false);
    pg.hang = false;
    expect(await a.leader.check()).toBe(true); // fresh session, lock was freed with the old one
  });

  it('never two runners in one tick, through crashes and restarts', async () => {
    const pg = new FakePg();
    const servers = [server(pg), server(pg), server(pg)];
    let rnd = 7;
    const random = () => (rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 60; round++) {
      // Sometimes the current runner's session dies between ticks.
      if (random() < 0.3) {
        const live = pg.connections.filter(c => !c.ended && pg.holder(JOB_RUNNER_KEY) === c.pid);
        live.forEach(c => c.kill());
      }
      const ran = await tick(servers);
      expect(ran.filter(Boolean)).toHaveLength(1);
    }
  });

  it('never throws, even when the session is unreachable', async () => {
    const pg = new FakePg();
    pg.down = true;
    const a = server(pg);
    await expect(a.leader.check()).resolves.toBe(false);
  });
});
