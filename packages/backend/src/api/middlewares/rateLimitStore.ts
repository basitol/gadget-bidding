import { MemoryStore } from 'express-rate-limit';
import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import config from '../../config';
import { getRedisClient } from '../../config/redis';
import logger from '../../utils/logger';

/**
 * Shared rate-limit counts for more than one backend instance (ROADMAP #14).
 *
 * express-rate-limit's default MemoryStore counts per process, so two instances would each allow
 * the full limit. With REDIS_URL set, every limiter counts in Redis instead (one key per client
 * per limiter, fixed window from the first hit, like MemoryStore). REDIS_URL unset → no store is
 * passed and express-rate-limit uses its MemoryStore exactly as before.
 *
 * Redis down, slow or not connected yet → that request is counted in a per-instance MemoryStore
 * instead of failing (a rate limiter must never take the API down). One warning per outage.
 */

/** The bit of the redis v4 client this store uses (a fake in tests). */
export interface RateLimitRedis {
  readonly isReady: boolean;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/** A command slower than this counts as Redis being unavailable for that request. */
const COMMAND_TIMEOUT_MS = 500;

// One counter per client per limiter: INCR, and start the window on the first hit only.
export const INCREMENT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}
`;

// Never creates a key (a DECR on a missing key would leave -1 with no expiry).
export const DECREMENT_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('DECR', KEYS[1])
end
return 0
`;

export const GET_SCRIPT = `
local hits = redis.call('GET', KEYS[1])
if not hits then
  return nil
end
return {tonumber(hits), redis.call('PTTL', KEYS[1])}
`;

export const RESET_SCRIPT = `return redis.call('DEL', KEYS[1])`;

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** One outage → one warning, shared by every limiter's store. */
export class RateLimitOutage {
  private down = false;
  constructor(private readonly log: Log) {}

  failed(error: unknown): void {
    if (this.down) return;
    this.down = true;
    const e = error as NodeJS.ErrnoException | undefined;
    const why = e?.code || e?.message || String(error);
    this.log.warn(
      `Rate limits: Redis unavailable (${why}); counting per instance until it's back`
    );
  }

  worked(): void {
    if (!this.down) return;
    this.down = false;
    this.log.info('Rate limits: Redis is back; counting across instances again');
  }
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const toInfo = (reply: unknown): ClientRateLimitInfo | undefined => {
  if (!Array.isArray(reply) || reply.length < 2) return undefined;
  const hits = Number(reply[0]);
  const ttl = Number(reply[1]);
  if (!Number.isFinite(hits)) return undefined;
  return {
    totalHits: hits,
    resetTime: Number.isFinite(ttl) && ttl >= 0 ? new Date(Date.now() + ttl) : undefined,
  };
};

export class SharedRateLimitStore implements Store {
  /** Keys live in Redis, so a hit on one instance counts on all of them. */
  localKeys = false;
  readonly prefix: string;
  private windowMs = 60_000;
  private readonly memory = new MemoryStore();

  constructor(
    prefix: string,
    private readonly getClient: () => RateLimitRedis | null,
    private readonly outage: RateLimitOutage,
    private readonly timeoutMs = COMMAND_TIMEOUT_MS
  ) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.memory.init(options);
  }

  /** Runs a script in Redis; undefined (→ memory) when Redis isn't usable right now. */
  private async run(script: string, key: string, args: string[] = []): Promise<{ reply: unknown } | undefined> {
    const client = this.getClient();
    if (!client) return undefined;
    if (!client.isReady) {
      this.outage.failed(new Error('not connected'));
      return undefined;
    }
    try {
      const reply = await withTimeout(
        client.eval(script, { keys: [this.prefix + key], arguments: args }),
        this.timeoutMs
      );
      this.outage.worked();
      return { reply };
    } catch (error) {
      this.outage.failed(error);
      return undefined;
    }
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const result = await this.run(INCREMENT_SCRIPT, key, [String(this.windowMs)]);
    const info = result && toInfo(result.reply);
    if (info && info.totalHits >= 1) return info;
    return this.memory.increment(key);
  }

  async decrement(key: string): Promise<void> {
    if (!(await this.run(DECREMENT_SCRIPT, key))) await this.memory.decrement(key);
  }

  async resetKey(key: string): Promise<void> {
    await this.run(RESET_SCRIPT, key);
    await this.memory.resetKey(key);
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const result = await this.run(GET_SCRIPT, key);
    if (result) return toInfo(result.reply);
    return this.memory.get(key);
  }

  shutdown(): void {
    this.memory.shutdown();
  }
}

const outage = new RateLimitOutage(logger);
// Staging and production must never share counters, even on one Redis.
const KEY_ROOT = `gb:${config.appEnv}:rl:`;

/**
 * The store for one limiter (each limiter needs its own instance and prefix). Undefined when
 * REDIS_URL is unset, so express-rate-limit keeps its default MemoryStore.
 */
export const sharedRateLimitStore = (scope: string): Store | undefined =>
  config.redis.url
    ? new SharedRateLimitStore(`${KEY_ROOT}${scope}:`, () => getRedisClient(), outage)
    : undefined;
