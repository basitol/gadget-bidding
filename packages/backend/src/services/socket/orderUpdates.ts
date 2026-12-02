import { Client } from 'pg';
import config from '../../config';
import logger from '../../utils/logger';
import { emitToAdmins } from './socket.service';

/**
 * "An order changed" for the admin dashboard (it refreshes queue counts on 'order:updated').
 *
 * Orders change in many places (webhooks, admin, seller, buyer, the job), so instead of emitting
 * from each one, the orders_notify_update trigger (migration 20261128200000_order_update_notify)
 * calls pg_notify('order_updated', <order id>) on commit, and this keeps one dedicated connection
 * LISTENing and forwards each notice to connected admins. Every backend instance listens and
 * tells only its own admins (with the Redis adapter a normal emit would reach each admin once per
 * instance), so it works with more than one.
 */
const CHANNEL = 'order_updated';
const RETRY_MS = 10_000;

let client: Client | null = null;
let stopped = true;
let retry: NodeJS.Timeout | null = null;

const reconnectLater = () => {
  if (stopped || retry) return;
  retry = setTimeout(() => {
    retry = null;
    void listen();
  }, RETRY_MS);
};

const drop = (c: Client) => {
  if (client === c) client = null;
  c.removeAllListeners();
  c.end().catch(() => {});
};

const listen = async () => {
  if (stopped) return;
  const c = new Client({ connectionString: config.database.url });
  c.on('notification', msg => {
    if (msg.channel === CHANNEL && msg.payload) {
      emitToAdmins('order:updated', { order_id: msg.payload }, { thisInstanceOnly: true });
    }
  });
  c.on('error', err => {
    logger.error('Order update listener lost its connection:', err);
    drop(c);
    reconnectLater();
  });
  c.on('end', () => {
    if (client !== c) return;
    client = null;
    reconnectLater();
  });

  try {
    await c.connect();
    await c.query(`LISTEN ${CHANNEL}`);
    client = c;
    logger.info('Listening for order updates');
  } catch (err) {
    logger.error('Order update listener could not start:', err);
    drop(c);
    reconnectLater();
  }
};

export const startOrderUpdateListener = () => {
  if (!stopped) return;
  stopped = false;
  void listen();
};

export const stopOrderUpdateListener = async () => {
  stopped = true;
  if (retry) clearTimeout(retry);
  retry = null;
  const c = client;
  client = null;
  if (c) {
    c.removeAllListeners();
    await c.end().catch(() => {});
  }
};
