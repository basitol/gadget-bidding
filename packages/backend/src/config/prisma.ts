import { PrismaClient } from '../generated/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import config from './index';
import pool from './database';
import logger from '../utils/logger';

// Prisma runs on the app's one pg pool (config/database.ts), the same one raw SQL uses.
const adapter = new PrismaPg(pool);

const createClient = () =>
  new PrismaClient({
    adapter,
    // Interactive transactions ($transaction(async tx => …)): the pool's acquire timeout decides
    // when a starved transaction gives up, so Prisma waits a little longer than the pool does
    // (otherwise Prisma abandons the wait, P2028, while the pool still hands it a connection to
    // roll back). 10 s to finish leaves room for row-lock waits (lockAuction, lockOrderRow)
    // when many requests hit one auction or order.
    transactionOptions: {
      maxWait: config.database.poolAcquireTimeoutMs + 1_000,
      timeout: 10_000,
    },
    // The full IMEI / serial is staff-only. Left out of every query (including `include: { gadget: true }`)
    // unless a query asks for it with `omit: { deviceIdentifier: false }` (admin listing review only).
    omit: {
      gadget: { deviceIdentifier: true, deviceIdentifierHash: true },
    },
    log: [
      { emit: 'event', level: 'query' },
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ],
  });

type AppPrismaClient = ReturnType<typeof createClient>;

// Create a singleton Prisma client
const globalForPrisma = globalThis as unknown as {
  prisma: AppPrismaClient | undefined;
};

// Initialize Prisma Client with adapter
export const prisma: AppPrismaClient = globalForPrisma.prisma ?? createClient();

// Log queries in development
if (process.env.NODE_ENV !== 'production') {
  prisma.$on('query' as never, (e: any) => {
    logger.debug(`Query: ${e.query}`);
    logger.debug(`Duration: ${e.duration}ms`);
  });
}

prisma.$on('error' as never, (e: any) => {
  logger.error('Prisma error:', e);
});

// Prevent multiple instances in development
if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

// Connect to database
export const connectDatabase = async (): Promise<void> => {
  try {
    await prisma.$connect();
    logger.info('Prisma connected to database');
  } catch (error) {
    logger.error('❌ Failed to connect to database:', error);
    throw error;
  }
};

// Disconnect from database: Prisma first, then the shared pool (once).
export const disconnectDatabase = async (): Promise<void> => {
  await prisma.$disconnect();
  if (!pool.ending) await pool.end();
  logger.info('Prisma disconnected from database');
};

// Transaction helper with proper typing
export const transaction = async <T>(
  fn: (
    tx: Omit<
      AppPrismaClient,
      '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
    >
  ) => Promise<T>
): Promise<T> => {
  return prisma.$transaction(fn);
};

export default prisma;
