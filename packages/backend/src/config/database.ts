import { Pool, PoolClient } from 'pg';
import config from './index';
import logger from '../utils/logger';

/**
 * The app's one PostgreSQL pool. Prisma's adapter (config/prisma.ts) and the raw-SQL helpers
 * below share it, so `DB_POOL_MAX` is the whole app's connection budget (plus the single LISTEN
 * connection in services/socket/orderUpdates.ts). Closed once, by `disconnectDatabase()`.
 */
const pool = new Pool({
  connectionString: config.database.url,
  host: config.database.host,
  port: config.database.port,
  database: config.database.name,
  user: config.database.user,
  password: config.database.password,
  min: config.database.poolMin,
  max: config.database.poolMax,
  // A query that can't get a connection in time fails ("timeout exceeded when trying to
  // connect") instead of queueing forever behind a busy pool.
  connectionTimeoutMillis: config.database.poolAcquireTimeoutMs,
  idleTimeoutMillis: 30_000,
  // Columns are UTC wall-clock TIMESTAMPs (Prisma reads and writes them as UTC). Pin the session
  // to UTC so raw SQL (NOW(), Date parameters) writes the same thing everywhere: production
  // Postgres already runs in GMT, but a local Postgres may follow the Mac's zone (Africa/Lagos),
  // which put raw-SQL times an hour off (e.g. an approved auction ended an hour late locally).
  options: '-c TimeZone=UTC',
});

pool.on('connect', () => {
  logger.debug('PostgreSQL pool opened a connection');
});

/** Just what's useful in a log line (pg puts the whole client object on idle errors). */
const brief = (err: Error) => ({ message: err.message, code: (err as { code?: string }).code });

// An idle connection died (database restart, network blip, idle kill). The pool has already
// dropped it and opens a fresh one on the next query, so log it and carry on.
pool.on('error', (err: Error) => {
  logger.error('Idle PostgreSQL connection error (the pool replaces it)', brief(err));
});

/**
 * Execute a SQL query
 */
export const query = async <T = any>(
  text: string,
  params?: any[]
): Promise<T[]> => {
  const start = Date.now();
  try {
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    logger.debug('Executed query', { text, duration, rows: result.rowCount });
    return result.rows;
  } catch (error) {
    logger.error('Query error:', error);
    throw error;
  }
};

/**
 * Get a client from the pool for transactions
 */
export const getClient = () => {
  return pool.connect();
};

/**
 * Execute a transaction
 */
export const transaction = async <T>(
  callback: (client: any) => Promise<T>
): Promise<T> => {
  const client: PoolClient = await getClient();
  // A checked-out client has no pool listener: without this, a dropped connection between
  // two queries would be an uncaught 'error' event. The next query on it fails and rolls back.
  const onError = (err: Error) => logger.error('PostgreSQL connection error inside a transaction', brief(err));
  client.on('error', onError);
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // The connection itself is gone: don't hand it back to the pool.
      broken = rollbackError as Error;
    }
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
};

export default pool;
