import http from 'http';
import type { Server as SocketServer } from 'socket.io';
import app from './app';
import config from './config';
import { validateEnvironment } from './config/env';
import { connectDatabase, disconnectDatabase } from './config/prisma';
import { connectRedis, disconnectRedis } from './config/redis';
import logger from './utils/logger';
import { initializeSocket } from './services/socket/socket.service';
import { startOrderUpdateListener, stopOrderUpdateListener } from './services/socket/orderUpdates';
import { startAuctionJob, stopAuctionJob } from './jobs/auction.job';
import { closeRedisAdapter } from './services/socket/socketAdapter';
import { lockSession } from './services/locks/advisoryLocks';

// Create HTTP server
const server = http.createServer(app);

// Track if we're shutting down
let isShuttingDown = false;
let io: SocketServer | null = null;

// Initialize connections and start server
async function startServer() {
  try {
    validateEnvironment();

    // Connect to database with Prisma
    await connectDatabase();

    // Redis is optional (REDIS_URL): skipped when unset; when set, a failed connection is
    // logged and retried in the background, never fatal (ROADMAP #27).
    await connectRedis();

    // Initialize Socket.io
    io = initializeSocket(server);
    logger.info('Socket.io initialized');
    startOrderUpdateListener();

    // Start background jobs. Every instance starts the timer; only the one holding the job lock
    // (Postgres advisory lock, jobs/jobRunner.ts) runs each tick.
    startAuctionJob();
    logger.info('Auction job started');

    // Start server
    server.listen(config.port, () => {
      logger.info(
        `Server running on port ${config.port} in ${config.nodeEnv} mode`
      );
      logger.info(
        `📡 API available at http://localhost:${config.port}/api/${config.apiVersion}`
      );
    });

    // Handle server errors
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        logger.error(
          `❌ Port ${config.port} is already in use. Retrying in 1 second...`
        );
        setTimeout(() => {
          server.close();
          server.listen(config.port);
        }, 1000);
      } else {
        logger.error('❌ Server error:', error);
        process.exit(1);
      }
    });
  } catch (error) {
    logger.error('❌ Failed to start server:', error);
    process.exit(1);
  }
}

// Graceful shutdown function
async function gracefulShutdown(signal: string) {
  if (isShuttingDown) {
    logger.info('Shutdown already in progress...');
    return;
  }

  isShuttingDown = true;
  logger.info(`${signal} signal received: closing HTTP server`);

  // Stop accepting new connections. socket.io's close() disconnects every websocket first, then
  // closes the HTTP server: an open app or dashboard would otherwise keep server.close() from
  // ever finishing, and the forced exit below would skip closing the job, Redis and the DB pool.
  const closeServer = (done: () => void) => (io ? void io.close(() => done()) : server.close(() => done()));
  closeServer(async () => {
    logger.info('HTTP server closed');

    try {
      // Stop background jobs (and hand the job lock to another instance)
      await stopAuctionJob();
      await stopOrderUpdateListener();
      logger.info('Background jobs stopped');

      // Close Redis connections (only if they were made): the socket adapter's two, then ours
      await closeRedisAdapter();
      if (await disconnectRedis()) {
        logger.info('Redis connection closed');
      }

      // The advisory-lock session (its own connection; ending it frees any lock it still holds)
      await lockSession.close();

      // Close Prisma and the shared pg pool (once)
      await disconnectDatabase();
      logger.info('Database connection closed');

      process.exit(0);
    } catch (error) {
      logger.error('Error during shutdown:', error);
      process.exit(1);
    }
  });

  // Force exit after 5 seconds if graceful shutdown fails
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 5000);
}

// Handle graceful shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', error => {
  logger.error('Uncaught Exception:', error);
  gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Start the server
startServer();
