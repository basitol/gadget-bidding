import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import config from '../../config';
import prisma from '../../config/prisma';
import logger from '../../utils/logger';
import { bidderLabel } from '../../utils/bidderLabel';
import { APP_VERSION_HEADER, checkAppVersion } from '../app/appConfig.service';
import * as biddingService from '../bidding/bidding.service';
import * as auctionService from '../auction/auction.service';
import * as supportService from '../support/support.service';
import type { JwtPayload } from '../../utils/jwt';
import { attachRedisAdapter } from './socketAdapter';
import { DEVICE_ID_HEADER, deviceHashFromHeader } from '../risk/accountLinks';
import { normalizeUserRole } from '@gadget-bidding/shared';
import { SessionUser, loadSessionUser } from '../auth/sessionUser';
import { ACCESS_COOKIE, cookieOriginAllowed, parseCookies } from '../../api/middlewares/authCookies';

let io: Server;
const ADMINS_ROOM = 'admins';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every socket of a signed-in user sits in this room. Per-user events go to the room, not to
 * socket ids kept in memory, so with the Redis adapter they reach the user's sockets on every
 * instance (ROADMAP #14).
 */
export const userRoom = (userId: string) => `user:${userId}`;

/**
 * A store's staff sit in its room (the owner's sockets are in their own user room), so the store's
 * sales, orders, hub and listing alerts reach them live too (notification.service alertStoreStaff).
 */
export const storeRoom = (sellerId: string) => `store:${sellerId}`;

/**
 * Initialize Socket.io server
 */
export const initializeSocket = (httpServer: HttpServer): Server => {
  io = new Server(httpServer, {
    cors: {
      origin: config.isDeployed ? config.corsOrigins : '*',
      methods: ['GET', 'POST'],
      credentials: true,
    },
    // Notice a dead mobile connection within ~45 s (25 s ping + 20 s wait); lower is too
    // aggressive for 3G.
    pingTimeout: 20000,
    pingInterval: 25000,
  });

  // REDIS_URL set → rooms span every instance (socketAdapter.ts); unset → in memory, one instance.
  attachRedisAdapter(io);

  // Authentication middleware
  io.use(async (socket, next) => {
    try {
      // The app sends its token; the admin dashboard's is in its httpOnly cookie (same site), taken
      // only from the dashboard's own origin.
      let token = socket.handshake.auth.token || socket.handshake.query.token;
      let viaCookie = false;
      if (!token) {
        const cookie = parseCookies(socket.handshake.headers.cookie)[ACCESS_COOKIE];
        if (cookie && cookieOriginAllowed(socket.handshake.headers.origin)) {
          token = cookie;
          viaCookie = true;
        }
      }

      if (!token || typeof token !== 'string') {
        return next(new Error('Authentication required'));
      }

      // The app reacts to these exact messages (mobile socket.service): "Token expired" →
      // refresh and retry; "Invalid token" → refresh once; "Server busy" → back off and retry;
      // "Account suspended" → stop.
      let decoded: JwtPayload;
      try {
        decoded = jwt.verify(token, config.jwt.secret) as JwtPayload;
      } catch (error) {
        return next(new Error(error instanceof jwt.TokenExpiredError ? 'Token expired' : 'Invalid token'));
      }
      // Same rules as the HTTP authenticate(): a suspended or deleted account can't connect, the role
      // comes from the database (not the token), and a signed-out session can't connect.
      let user: SessionUser | null;
      let staffOf: { sellerId: string } | null = null;
      try {
        user = await loadSessionUser(decoded.user_id, decoded.sid);
        if (user && normalizeUserRole(user.role) === 'staff') {
          staffOf = (
            await prisma.user.findUnique({ where: { id: user.id }, select: { staffOf: { select: { sellerId: true } } } })
          )?.staffOf ?? null;
        }
      } catch (error) {
        logger.error('Socket auth lookup failed:', error);
        return next(new Error('Server busy'));
      }
      if (!user || user.isActive === false) {
        return next(new Error('Account suspended'));
      }
      const role = normalizeUserRole(user.role);
      if (decoded.sid && !user.session?.live) return next(new Error('Invalid token'));
      if (viaCookie && (role !== 'admin' || !decoded.sid)) return next(new Error('Invalid token'));
      // Store staff taken off the team can't connect (the app's next API call explains why).
      if (role === 'staff' && !staffOf) return next(new Error('Account suspended'));
      socket.data.user = { ...decoded, role };
      socket.data.storeId = role === 'staff' ? staffOf?.sellerId : undefined;
      // Optional, like the X-App-Version header: only clients that send it can be gated by it.
      const version = socket.handshake.auth.appVersion ?? socket.handshake.headers[APP_VERSION_HEADER];
      socket.data.appVersion = typeof version === 'string' ? version : undefined;
      // The phone, like X-Device-Id on REST: bids from the seller's own phone are refused.
      socket.data.deviceHash = deviceHashFromHeader(
        socket.handshake.auth.deviceId ?? socket.handshake.headers[DEVICE_ID_HEADER]
      );
      next();
    } catch (error) {
      logger.error('Socket authentication error:', error);
      next(new Error('Server busy'));
    }
  });

  // Connection handler
  io.on('connection', (socket: Socket) => {
    const userId = socket.data.user?.user_id;

    if (userId) {
      // emitToUser reaches every socket in this room, on whichever instance it's connected.
      socket.join(userRoom(userId));
      logger.info(`User connected: ${userId} (socket: ${socket.id})`);
    }

    // Store staff: their store's alerts, live.
    if (socket.data.storeId) {
      socket.join(storeRoom(socket.data.storeId));
    }

    // Admins share a room for back-office signals (e.g. 'order:updated' from orderUpdates.ts).
    if (socket.data.user?.role === 'admin') {
      socket.join(ADMINS_ROOM);
    }

    // Join support thread room: only the thread's owner (buyer or seller) or an admin.
    socket.on('support:join', async (threadId: string) => {
      if (!threadId || typeof threadId !== 'string' || !UUID_RE.test(threadId))
        return;
      try {
        if (!(await supportService.canWatchThread(threadId, socket.data.user)))
          return;
        socket.join(`support:${threadId}`);
        logger.info(
          `User ${userId} joined support thread room ${threadId} (socket: ${socket.id})`
        );
      } catch (error) {
        logger.error('Join support thread error:', error);
      }
    });

    socket.on('support:leave', (threadId: string) => {
      if (!threadId || typeof threadId !== 'string') return;
      socket.leave(`support:${threadId}`);
    });

    // Join auction room
    socket.on('auction:join', async (auctionId: string) => {
      try {
        // Validate auction exists
        const auction = await auctionService.getAuctionById(auctionId);
        if (!auction) {
          socket.emit('error', { message: 'Auction not found' });
          return;
        }

        // Join the room
        socket.join(`auction:${auctionId}`);

        // Send current auction state
        const timeRemaining = Math.max(
          0,
          new Date(auction.end_time).getTime() - Date.now()
        );

        socket.emit('auction:state', {
          auction,
          currentPrice: auction.current_price,
          totalBids: auction.total_bids,
          timeRemaining,
          isActive: auction.status === 'active',
        });

        logger.info(`User ${userId} joined auction room: ${auctionId}`);
      } catch (error) {
        logger.error('Join auction error:', error);
        socket.emit('error', { message: 'Failed to join auction' });
      }
    });

    // Leave auction room
    socket.on('auction:leave', (auctionId: string) => {
      socket.leave(`auction:${auctionId}`);

      logger.info(`User ${userId} left auction room: ${auctionId}`);
    });

    // Place bid via socket
    socket.on(
      'bid:place',
      async (data: { auctionId: string; amount: number }) => {
        try {
          if (!userId) {
            socket.emit('error', { message: 'Authentication required' });
            return;
          }

          // Same minimum-version gate as POST /bids (maintenance is re-checked inside placeBid).
          await checkAppVersion(socket.data.appVersion);

          const { bid, previousHighBidderId, auction } = await biddingService.placeBid(
            userId,
            { auction_id: data.auctionId, amount: data.amount },
            { deviceHash: socket.data.deviceHash }
          );

          // Emit bid placed to all users in the auction room
          io.to(`auction:${data.auctionId}`).emit('bid:placed', {
            bid,
            bidder: {
              id: userId,
              full_name: bidderLabel(userId),
            },
            amount: data.amount,
            timestamp: new Date(),
            totalBids: auction.total_bids,
            currentPrice: auction.current_price,
            endTime: auction.end_time,
          });

          // Notify previous high bidder they've been outbid
          if (previousHighBidderId && previousHighBidderId !== userId) {
            emitToUser(previousHighBidderId, 'bid:outbid', {
              auctionId: data.auctionId,
              newHighestBid: data.amount,
              message: `You've been outbid! New highest bid: ₦${data.amount.toLocaleString()}`,
            });
            // Saved notification + push. Imported lazily: notification.service imports this file.
            import('../notification/notification.service')
              .then(n => n.notifyOutbidForAuction(previousHighBidderId, data.auctionId, data.amount))
              .catch(err => logger.error('Outbid notification failed:', err));
          }

          // Confirm to bidder
          socket.emit('bid:confirmed', { bid });

          // Let auto-bids answer (lazy import: autobid.service imports this file).
          import('../buyer/autobid.service')
            .then(a => a.resolveAutoBids(data.auctionId))
            .catch(err => logger.error('Auto-bid resolution failed:', err));

          logger.info(`Bid placed via socket: ${bid.id}`);
        } catch (error: any) {
          logger.error('Socket bid error:', error);
          socket.emit('bid:error', {
            message: error.message || 'Failed to place bid',
            // MAINTENANCE → the app shows the maintenance screen.
            ...(error?.code === 'MAINTENANCE' && { code: error.code, maintenance: error.maintenance }),
            // APP_UPDATE_REQUIRED → "Time to update".
            ...(error?.code === 'APP_UPDATE_REQUIRED' && { code: error.code, min_version: error.release?.min_version }),
            // BIDDING_FEE_DUE / BIDDING_PAUSED / … → the Account screen.
            ...(error instanceof biddingService.BiddingBlockedError && { code: error.code, ...error.data }),
          });
        }
      }
    );

    // Disconnect handler (socket.io drops the socket from its rooms by itself)
    socket.on('disconnect', () => {
      logger.info(`User disconnected: ${userId} (socket: ${socket.id})`);
    });
  });

  logger.info('Socket.io server initialized');

  return io;
};

/**
 * Get Socket.io server instance
 */
export const getIO = (): Server => {
  if (!io) {
    throw new Error('Socket.io not initialized');
  }
  return io;
};

/**
 * Emit event to a specific user (all their connected sockets, on every instance)
 */
export const emitToUser = (userId: string, event: string, data: any): void => {
  if (!io) return;
  io.to(userRoom(userId)).emit(event, data);
};

/** Emit to the store's staff (every instance). The owner is reached through their own user room. */
export const emitToStore = (sellerId: string, event: string, data: any): void => {
  if (!io) return;
  io.to(storeRoom(sellerId)).emit(event, data);
};

/**
 * Close every socket a user has open, on every instance (e.g. store staff just taken off the team,
 * so they stop getting the store's alerts at once).
 */
export const disconnectUser = (userId: string): void => {
  if (!io) return;
  io.in(userRoom(userId)).disconnectSockets(true);
};

/**
 * Emit event to every connected admin. `thisInstanceOnly`: for signals every instance raises by
 * itself (orderUpdates.ts: each instance LISTENs), which would otherwise reach admins once per
 * instance through the Redis adapter.
 */
export const emitToAdmins = (event: string, data: any, opts: { thisInstanceOnly?: boolean } = {}): void => {
  if (!io) return;
  (opts.thisInstanceOnly ? io.local : io).to(ADMINS_ROOM).emit(event, data);
};

/**
 * Emit event to all users in an auction room
 */
export const emitToAuction = (
  auctionId: string,
  event: string,
  data: any
): void => {
  if (!io) return;
  io.to(`auction:${auctionId}`).emit(event, data);
};

/**
 * Emit event to everyone watching a support thread
 */
export const emitToSupportThread = (
  threadId: string,
  event: string,
  data: any
): void => {
  if (!io) return;
  io.to(`support:${threadId}`).emit(event, data);
};

/**
 * Broadcast auction ended event
 */
export const broadcastAuctionEnded = (
  auctionId: string,
  winnerId?: string,
  finalPrice?: number
): void => {
  emitToAuction(auctionId, 'auction:ended', {
    auctionId,
    winnerId,
    finalPrice,
    timestamp: new Date(),
  });

  // Notify winner
  if (winnerId) {
    emitToUser(winnerId, 'auction:won', {
      auctionId,
      finalPrice,
      message: `Congratulations! You won the auction for ₦${finalPrice?.toLocaleString()}`,
    });
  }
};

/**
 * Broadcast auction starting soon
 */
export const broadcastAuctionStartingSoon = (
  auctionId: string,
  minutesRemaining: number
): void => {
  emitToAuction(auctionId, 'auction:starting_soon', {
    auctionId,
    minutesRemaining,
    message: `Auction starting in ${minutesRemaining} minutes!`,
  });
};

/**
 * Broadcast auction ending soon
 */
export const broadcastAuctionEndingSoon = (
  auctionId: string,
  minutesRemaining: number
): void => {
  emitToAuction(auctionId, 'auction:ending_soon', {
    auctionId,
    minutesRemaining,
    message: `Auction ending in ${minutesRemaining} minutes!`,
  });
};

/**
 * Broadcast auction extended
 */
export const broadcastAuctionExtended = (
  auctionId: string,
  newEndTime: Date,
  extendedMinutes: number
): void => {
  emitToAuction(auctionId, 'auction:extended', {
    auctionId,
    newEndTime,
    extendedMinutes,
    message: `Auction extended by ${extendedMinutes} minutes!`,
  });
};
