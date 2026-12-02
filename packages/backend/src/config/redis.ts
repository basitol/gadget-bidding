import { createClient, RedisClientType } from 'redis';
import config from './index';
import logger from '../utils/logger';

// Redis is optional (ROADMAP #27). One instance needs nothing from it. More than one needs it
// for two things (ROADMAP #14): the socket.io adapter (services/socket/socketAdapter.ts: events
// reach sockets on every instance) and shared rate-limit counts (api/middlewares/
// rateLimitStore.ts). The job runner and the auto-bid lock use Postgres, not Redis.
// REDIS_URL unset → no client at all and the backend runs single-instance. Set → we connect, but
// a missing or dropped Redis never stops startup, never crashes the process and is logged once
// per outage; while it's down, events and rate limits stay inside each instance.

export type RedisStatus = 'disabled' | 'ok' | 'down';

/** Longest wait between reconnect attempts while Redis is unreachable. */
const MAX_RECONNECT_DELAY_MS = 30_000;
/** How long startup waits for the first connection attempt before carrying on without it. */
const FIRST_ATTEMPT_WAIT_MS = 3_000;
/** Health ping and graceful quit give up after this. */
const COMMAND_TIMEOUT_MS = 1_000;

let client: RedisClientType | null = null;
let outageLogged = false;

const describe = (err: unknown): string => {
  const e = err as NodeJS.ErrnoException | undefined;
  return e?.code || e?.message || e?.name || String(err);
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Connect if REDIS_URL is set. Never throws and never holds startup for more than a few seconds. */
export const connectRedis = async (): Promise<void> => {
  if (!config.redis.url) {
    logger.info('Redis disabled (REDIS_URL not set)');
    return;
  }

  let redis: RedisClientType;
  try {
    redis = createClient({
      url: config.redis.url,
      // Fail commands at once while disconnected instead of queueing them in memory.
      disableOfflineQueue: true,
      socket: {
        // Keep retrying in the background (1 s, 2 s, 4 s … capped at 30 s) so Redis coming back
        // is picked up without a restart; the 'error' handler logs only the first failure.
        reconnectStrategy: (retries: number) =>
          Math.min(1000 * 2 ** Math.min(retries, 5), MAX_RECONNECT_DELAY_MS),
      },
    });
  } catch (error) {
    // e.g. a malformed REDIS_URL. Never log the URL itself: it can carry a password.
    logger.warn(
      `Redis unavailable (${describe(error)}): REDIS_URL could not be used; running without Redis`
    );
    return;
  }

  // An EventEmitter 'error' without a listener would crash the process: always listen.
  redis.on('error', (err: unknown) => {
    if (outageLogged) return;
    outageLogged = true;
    logger.warn(
      `Redis unavailable (${describe(err)}): running without it, retrying in the background`
    );
  });
  redis.on('ready', () => {
    logger.info(outageLogged ? 'Redis reconnected' : 'Redis connected');
    outageLogged = false;
  });

  client = redis;

  // Wait for the first attempt (ready or failed), at most FIRST_ATTEMPT_WAIT_MS; reconnects then
  // carry on in the background. connect() only settles once Redis is ready or we disconnect.
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      redis.off('ready', done);
      redis.off('error', done);
      resolve();
    };
    const timer = setTimeout(done, FIRST_ATTEMPT_WAIT_MS);
    redis.once('ready', done);
    redis.once('error', done);
    redis.connect().catch(() => {
      // Already reported by the 'error' handler.
    });
  });
};

/**
 * The shared client (rate-limit store, source of the socket adapter's pub/sub copies), or null
 * when REDIS_URL is unset or unusable. It may be down: check `isReady` before each command.
 */
export const getRedisClient = (): RedisClientType | null => client;

/** For /api/v1/health: information only, never makes the API unhealthy. */
export const getRedisStatus = async (): Promise<RedisStatus> => {
  if (!config.redis.url) return 'disabled';
  if (!client?.isReady) return 'down';
  try {
    await withTimeout(client.ping(), COMMAND_TIMEOUT_MS);
    return 'ok';
  } catch {
    return 'down';
  }
};

/** Close the client if there is one. Returns true when a live connection was closed. */
export const disconnectRedis = async (): Promise<boolean> => {
  const redis = client;
  client = null;
  if (!redis?.isOpen) return false;

  if (!redis.isReady) {
    // Still retrying: just stop.
    await redis.disconnect().catch(() => undefined);
    return false;
  }

  try {
    await withTimeout(redis.quit(), COMMAND_TIMEOUT_MS);
  } catch (error) {
    logger.warn(`Redis quit failed (${describe(error)})`);
  }
  return true;
};
