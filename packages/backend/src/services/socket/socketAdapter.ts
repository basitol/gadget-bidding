import type { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { RedisClientType } from 'redis';
import config from '../../config';
import { getRedisClient } from '../../config/redis';
import logger from '../../utils/logger';

/**
 * Socket.io across instances (ROADMAP #14). With REDIS_URL set, the Redis adapter publishes every
 * room emit (auction rooms, `user:<id>`, `admins`, support threads) and each instance delivers it
 * to its own sockets in that room, so a bid placed through one instance reaches a phone connected
 * to another. REDIS_URL unset → the default in-memory adapter, exactly as on one instance.
 *
 * Redis down → emits still reach this instance's sockets (the adapter always delivers locally
 * first); other instances miss them until Redis is back. The shared client in config/redis.ts
 * already logs the outage, so the two copies here stay quiet about it.
 */

const COMMAND_TIMEOUT_MS = 1_000;

let pub: RedisClientType | null = null;
let sub: RedisClientType | null = null;
/** Shutdown: subscriptions still queued are dropped on purpose, not retried. */
let closing = false;

const describe = (err: unknown): string => {
  const e = err as NodeJS.ErrnoException | undefined;
  return e?.code || e?.message || e?.name || String(err);
};

/**
 * The adapter publishes without awaiting or catching. Publishing fails fast while Redis is down
 * (no offline queue: a long outage must not pile events up in memory), so failures are dropped
 * here instead of surfacing as unhandled rejections.
 */
const quietPublisher = (client: RedisClientType): RedisClientType =>
  new Proxy(client, {
    get(target, prop) {
      if (prop === 'publish' || prop === 'PUBLISH') {
        return (channel: string, message: string | Buffer) =>
          target.isReady
            ? target.publish(channel, message).catch(err => {
                logger.debug(`Socket adapter: publish failed (${describe(err)})`);
                return 0;
              })
            : Promise.resolve(0);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

const SUBSCRIBE = new Set<PropertyKey>(['subscribe', 'SUBSCRIBE', 'pSubscribe', 'PSUBSCRIBE']);
const UNSUBSCRIBE = new Set<PropertyKey>(['unsubscribe', 'UNSUBSCRIBE', 'pUnsubscribe', 'PUNSUBSCRIBE']);

/**
 * The adapter subscribes once, when it's created, and doesn't catch. The redis client only
 * remembers (and re-sends after a reconnect) subscriptions Redis confirmed. With Redis down at
 * startup (or dropping mid-command) the SUBSCRIBE is rejected, so it's retried here on the next
 * 'ready' instead of being lost for good.
 */
const resilientSubscriber = (client: RedisClientType): RedisClientType =>
  new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (SUBSCRIBE.has(prop)) {
        return (...args: unknown[]) => {
          const attempt = () => {
            (value as (...a: unknown[]) => Promise<unknown>).apply(target, args).catch(err => {
              if (closing) return;
              logger.warn(`Socket adapter: subscribing failed (${describe(err)}); retrying when Redis is back`);
              target.once('ready', attempt);
            });
          };
          attempt();
          return Promise.resolve();
        };
      }
      if (UNSUBSCRIBE.has(prop)) {
        return (...args: unknown[]) =>
          (value as (...a: unknown[]) => Promise<unknown>).apply(target, args).catch(() => undefined);
      }
      return value.bind(target);
    },
  });

/** Switch socket.io to the Redis adapter when REDIS_URL is set. Call before any socket connects. */
export const attachRedisAdapter = (io: Server): boolean => {
  const base = getRedisClient();
  if (!base) return false;

  // Both keep the shared client's options, including no offline queue: a failed connection
  // attempt then rejects queued commands outright. (With an offline queue, @redis/client 1.x
  // resets its pub/sub state on a failed attempt but keeps a queued SUBSCRIBE; its replies then
  // arrive unexpected and throw an uncaught exception once Redis comes up.)
  const pubClient = base.duplicate();
  const subClient = base.duplicate();
  pubClient.on('error', err => logger.debug(`Socket adapter publisher: ${describe(err)}`));
  subClient.on('error', err => logger.debug(`Socket adapter subscriber: ${describe(err)}`));
  // Both keep reconnecting in the background (same strategy as the shared client).
  pubClient.connect().catch(() => undefined);
  subClient.connect().catch(() => undefined);
  pub = pubClient;
  sub = subClient;

  io.adapter(
    createAdapter(quietPublisher(pubClient), resilientSubscriber(subClient), {
      // Staging and production must never see each other's events, even on one Redis.
      key: `gb:${config.appEnv}:socket.io`,
    })
  );
  logger.info('Socket.io Redis adapter on: events reach sockets on every instance');
  return true;
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Shutdown, after io.close(): close the adapter's two Redis connections. */
export const closeRedisAdapter = async (): Promise<void> => {
  closing = true;
  const clients = [pub, sub];
  pub = null;
  sub = null;
  for (const c of clients) {
    if (!c?.isOpen) continue;
    if (c.isReady) {
      await withTimeout(c.quit(), COMMAND_TIMEOUT_MS).catch(() => c.disconnect().catch(() => undefined));
    } else {
      await c.disconnect().catch(() => undefined);
    }
  }
};
