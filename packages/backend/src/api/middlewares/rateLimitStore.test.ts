/**
 * The shared rate-limit store (ROADMAP #14) against an in-memory fake of the Redis scripts: two
 * "instances" share one limit, the window starts on the first hit, and a missing, failing or
 * slow Redis falls back to per-instance counting with one warning per outage. The real Redis is
 * exercised by the two-instance proof (src/scripts/multi-instance-proof.ts).
 */

import rateLimit from 'express-rate-limit';
import {
  DECREMENT_SCRIPT,
  GET_SCRIPT,
  INCREMENT_SCRIPT,
  RESET_SCRIPT,
  RateLimitOutage,
  RateLimitRedis,
  SharedRateLimitStore,
  sharedRateLimitStore,
} from './rateLimitStore';

jest.mock('../../config/redis', () => ({ getRedisClient: () => null }));

/** Executes the store's four scripts the way Redis would, with a clock the test moves. */
class FakeRedis implements RateLimitRedis {
  isReady = true;
  now = 1_000_000;
  fail: Error | null = null;
  hang = false;
  readonly data = new Map<string, { value: number; expiresAt: number | null }>();
  readonly expireCalls: string[] = [];

  private live(key: string) {
    const entry = this.data.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= this.now) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  private pttl(key: string) {
    const entry = this.live(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : entry.expiresAt - this.now;
  }

  async eval(script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }): Promise<unknown> {
    if (this.hang) return new Promise(() => undefined);
    if (this.fail) throw this.fail;
    const key = keys[0];
    switch (script) {
      case INCREMENT_SCRIPT: {
        const entry = this.live(key) ?? { value: 0, expiresAt: null };
        entry.value += 1;
        this.data.set(key, entry);
        let ttl = this.pttl(key);
        if (ttl < 0) {
          entry.expiresAt = this.now + Number(args[0]);
          this.expireCalls.push(key);
          ttl = Number(args[0]);
        }
        return [entry.value, ttl];
      }
      case DECREMENT_SCRIPT: {
        const entry = this.live(key);
        if (entry) entry.value -= 1;
        return 0;
      }
      case GET_SCRIPT: {
        const entry = this.live(key);
        return entry ? [entry.value, this.pttl(key)] : null;
      }
      case RESET_SCRIPT:
        return this.data.delete(key) ? 1 : 0;
      default:
        throw new Error('unknown script');
    }
  }
}

const WINDOW = 60_000;
const quietLog = () => ({ info: jest.fn(), warn: jest.fn() });

/** A store as one backend instance would build it (init is what express-rate-limit calls). */
const makeStore = (
  client: () => RateLimitRedis | null,
  outage = new RateLimitOutage(quietLog()),
  prefix = 'gb:test:rl:bid:',
  timeoutMs = 50
) => {
  const store = new SharedRateLimitStore(prefix, client, outage, timeoutMs);
  store.init({ windowMs: WINDOW } as never);
  return store;
};

afterEach(() => jest.restoreAllMocks());

describe('sharedRateLimitStore', () => {
  it('is not used without REDIS_URL, so express-rate-limit keeps its MemoryStore', () => {
    expect(sharedRateLimitStore('bid')).toBeUndefined();
  });
});

describe('SharedRateLimitStore with Redis up', () => {
  it('counts hits from two instances against one limit', async () => {
    const redis = new FakeRedis();
    const a = makeStore(() => redis);
    const b = makeStore(() => redis);

    const hits = [];
    for (const store of [a, b, a, b, b]) hits.push((await store.increment('203.0.113.7')).totalHits);
    expect(hits).toEqual([1, 2, 3, 4, 5]);
    expect(redis.data.get('gb:test:rl:bid:203.0.113.7')?.value).toBe(5);
  });

  it('starts the window on the first hit only and reports when it resets', async () => {
    const redis = new FakeRedis();
    const store = makeStore(() => redis);

    const first = await store.increment('k');
    redis.now += 20_000;
    const second = await store.increment('k');
    expect(redis.expireCalls).toEqual(['gb:test:rl:bid:k']);
    expect(second.totalHits).toBe(2);
    // ~40 s left on the window, not a fresh 60 s.
    const left = second.resetTime!.getTime() - Date.now();
    expect(left).toBeGreaterThan(39_000);
    expect(left).toBeLessThanOrEqual(40_000);
    expect(first.resetTime!.getTime() - Date.now()).toBeGreaterThan(59_000);

    redis.now += 40_000; // window over
    expect((await store.increment('k')).totalHits).toBe(1);
  });

  it('keeps limiters apart by prefix', async () => {
    const redis = new FakeRedis();
    const bid = makeStore(() => redis, undefined, 'gb:test:rl:bid:');
    const otp = makeStore(() => redis, undefined, 'gb:test:rl:otp:');
    await bid.increment('ip');
    await bid.increment('ip');
    expect((await otp.increment('ip')).totalHits).toBe(1);
  });

  it('decrement never creates a key; resetKey and get work on the shared count', async () => {
    const redis = new FakeRedis();
    const store = makeStore(() => redis);
    await store.decrement('nobody');
    expect(redis.data.size).toBe(0);

    await store.increment('ip');
    await store.increment('ip');
    await store.decrement('ip');
    expect((await store.get('ip'))?.totalHits).toBe(1);
    await store.resetKey('ip');
    expect(await store.get('ip')).toBeUndefined();
  });
});

describe('SharedRateLimitStore when Redis is unavailable', () => {
  it('counts in memory per instance when there is no client', async () => {
    const store = makeStore(() => null);
    expect((await store.increment('ip')).totalHits).toBe(1);
    expect((await store.increment('ip')).totalHits).toBe(2);
  });

  it('falls back to memory while Redis is down, warns once per outage and says when it is back', async () => {
    const log = quietLog();
    const outage = new RateLimitOutage(log);
    const redis = new FakeRedis();
    const a = makeStore(() => redis, outage);
    const b = makeStore(() => redis, outage, 'gb:test:rl:otp:');

    redis.isReady = false;
    await a.increment('ip');
    await b.increment('ip');
    redis.isReady = true;
    redis.fail = Object.assign(new Error('Socket closed unexpectedly'), { code: 'ECONNRESET' });
    expect((await a.increment('ip')).totalHits).toBe(2); // the memory count went on
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toMatch(/Rate limits: Redis unavailable \(not connected\); counting per instance/);

    redis.fail = null;
    expect((await a.increment('ip')).totalHits).toBe(1); // back on the shared count
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0][0]).toMatch(/Redis is back/);

    redis.fail = new Error('down again');
    await a.increment('ip');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('does not hold a request on a slow Redis', async () => {
    const redis = new FakeRedis();
    redis.hang = true;
    const store = makeStore(() => redis, new RateLimitOutage(quietLog()), 'p:', 30);
    const started = Date.now();
    expect((await store.increment('ip')).totalHits).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('express-rate-limit with the shared store', () => {
  type FakeRes = { statusCode: number; body?: unknown; headersSent: boolean; writableEnded: boolean } & Record<string, any>;

  const request = () =>
    ({ ip: '203.0.113.7', method: 'POST', path: '/bids', headers: {}, app: { get: () => false } }) as never;
  const response = (): FakeRes => {
    const res: FakeRes = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader: jest.fn(),
      append: jest.fn(),
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      send(body: unknown) {
        res.body = body;
        res.writableEnded = true;
        return res;
      },
      json(body: unknown) {
        return res.send(body);
      },
    };
    return res;
  };

  /** One limiter per "instance", each with its own store (as in security.middleware.ts). */
  const limiter = (redis: FakeRedis) =>
    rateLimit({ windowMs: WINDOW, max: 3, standardHeaders: true, legacyHeaders: false, store: makeStore(() => redis) });

  const hit = async (mw: ReturnType<typeof limiter>) => {
    const res = response();
    let passed = false;
    await mw(request(), res as never, () => {
      passed = true;
    });
    return passed ? 'ok' : res.statusCode;
  };

  it('requests split across two instances hit one limit', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const redis = new FakeRedis();
    const instanceA = limiter(redis);
    const instanceB = limiter(redis);

    const results = [];
    for (const mw of [instanceA, instanceB, instanceA, instanceB, instanceA]) results.push(await hit(mw));
    expect(results).toEqual(['ok', 'ok', 'ok', 429, 429]);
    // No express-rate-limit validation complaints (double count, store reuse, bad hits).
    expect(consoleError).not.toHaveBeenCalled();
  });
});
