import { io, Socket } from 'socket.io-client';
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import axios from 'axios';
import { SOCKET_URL, STORAGE_KEYS, API_BASE_URL } from '../constants';
import { Bid, Auction } from '../types';

type SocketCallback<T> = (data: T) => void;

/** Retry after a refused handshake: 1 s, 2 s, 4 s … up to 30 s, with jitter. */
const backoffMs = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);

/**
 * One socket for the signed-in session.
 * - The token is read (and refreshed if close to expiry) on every connect and reconnect, so a
 *   reconnect after 15+ minutes never replays an expired token.
 * - Network drops use socket.io's own reconnection (no attempt limit, backoff up to 30 s).
 *   Handshakes the server refuses ("Token expired", "Server busy") don't auto-retry in
 *   socket.io, so we retry with our own backoff, forcing a token refresh when it expired.
 * - Rooms (auctions, support threads) are remembered and re-joined after every reconnect.
 * - Coming back to the foreground reconnects straight away.
 */
class SocketService {
  private socket: Socket | null = null;
  private listeners: Map<string, Set<SocketCallback<any>>> = new Map();
  /** auctionId → how many screens are watching it (leave only when the last one goes). */
  private auctionRooms = new Map<string, number>();
  private supportRooms = new Set<string>();
  private forceRefresh = false;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private appStateSub: { remove: () => void } | null = null;

  // Refresh token if needed (or always, after the server said it expired)
  private async getValidToken(force = false): Promise<string | null> {
    let token = await SecureStore.getItemAsync(STORAGE_KEYS.ACCESS_TOKEN);

    if (!token) {
      return null;
    }

    let refresh = force;
    try {
      const payload = JSON.parse(atob(token.split('.')[1]));
      // Refresh when it expires within a minute (the phone's clock may be a little off).
      if (payload.exp * 1000 - Date.now() < 60_000) refresh = true;
    } catch {
      // Can't read it: use it as-is and let the server decide.
    }
    if (!refresh) return token;

    const refreshToken = await SecureStore.getItemAsync(STORAGE_KEYS.REFRESH_TOKEN);
    if (!refreshToken) return null;
    try {
      const response = await axios.post(
        `${API_BASE_URL}/auth/refresh-token`,
        { refresh_token: refreshToken },
        { timeout: 15_000 }
      );
      const { access_token, refresh_token: newRefreshToken } = response.data.data || {};
      if (access_token && typeof access_token === 'string') {
        await SecureStore.setItemAsync(STORAGE_KEYS.ACCESS_TOKEN, access_token);
        token = access_token;
      }
      if (newRefreshToken && typeof newRefreshToken === 'string') {
        await SecureStore.setItemAsync(STORAGE_KEYS.REFRESH_TOKEN, newRefreshToken);
      }
    } catch {
      // No network or refresh refused: keep the old token; the next attempt tries again.
    }
    return token;
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer || !this.socket) return;
    const wait = backoffMs(this.retryAttempt++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && this.socket && !this.socket.connected) this.socket.connect();
    }, wait);
  }

  private rejoinRooms(): void {
    if (!this.socket?.connected) return;
    this.auctionRooms.forEach((_count, auctionId) => this.socket?.emit('auction:join', auctionId));
    this.supportRooms.forEach(threadId => this.socket?.emit('support:join', threadId));
  }

  // Connect to socket server (safe to call from every screen: there is only ever one socket)
  async connect(): Promise<void> {
    this.stopped = false;
    if (!this.appStateSub) {
      this.appStateSub = AppState.addEventListener('change', state => {
        if (state === 'active' && this.socket && !this.socket.connected && !this.stopped) {
          this.retryAttempt = 0;
          this.socket.connect();
        }
      });
    }

    if (this.socket) {
      if (this.socket.connected) return;
      // Already trying (socket.io reconnecting or our backoff timer): don't start another.
      if (!this.socket.active && !this.retryTimer) this.socket.connect();
      return this.waitForConnect(5000);
    }

    if (!(await SecureStore.getItemAsync(STORAGE_KEYS.ACCESS_TOKEN))) return; // signed out

    this.socket = io(SOCKET_URL, {
      // Called on every connect and reconnect, so the token is always current.
      auth: cb => {
        const force = this.forceRefresh;
        this.forceRefresh = false;
        this.getValidToken(force).then(token => cb({ token: token ?? '' }));
      },
      // WebSocket first; long-polling if a carrier or Wi-Fi proxy blocks WebSockets.
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30_000,
      randomizationFactor: 0.5,
    });

    this.socket.on('connect', () => {
      this.retryAttempt = 0;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.rejoinRooms();
      // Screens refetch what they show: bids may have landed while we were away.
      this.emit('reconnected', {});
    });

    this.socket.on('connect_error', error => {
      const message = error?.message || '';
      if (message === 'Account suspended') {
        this.stopped = true; // the API will sign them out on its next call
        return;
      }
      if (message === 'Token expired' || message === 'Invalid token') {
        // Get a new token before the next try, even if the phone's clock thinks it's still valid.
        this.forceRefresh = true;
      }
      // socket.io retries network errors itself; refused handshakes (socket.active false) need us.
      if (!this.socket?.active) this.scheduleRetry();
    });

    this.setupEventListeners();
    return this.waitForConnect(5000);
  }

  /** Resolves when connected, or after `ms` either way (callers never block on the network). */
  private waitForConnect(ms: number): Promise<void> {
    return new Promise(resolve => {
      if (!this.socket || this.socket.connected) return resolve();
      const done = () => {
        clearTimeout(t);
        this.socket?.off('connect', done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.socket.on('connect', done);
    });
  }

  // Disconnect from socket server (sign out)
  disconnect(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.appStateSub?.remove();
    this.appStateSub = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.auctionRooms.clear();
    this.supportRooms.clear();
    this.listeners.clear();
  }

  // Join auction room (remembered and re-joined after reconnects)
  joinAuction(auctionId: string): void {
    this.auctionRooms.set(auctionId, (this.auctionRooms.get(auctionId) ?? 0) + 1);
    if (this.socket?.connected) this.socket.emit('auction:join', auctionId);
  }

  // Leave auction room (only once no screen is watching it)
  leaveAuction(auctionId: string): void {
    const left = (this.auctionRooms.get(auctionId) ?? 1) - 1;
    if (left > 0) {
      this.auctionRooms.set(auctionId, left);
      return;
    }
    this.auctionRooms.delete(auctionId);
    if (this.socket?.connected) this.socket.emit('auction:leave', auctionId);
  }

  joinSupportThread(threadId: string): void {
    if (!threadId) return;
    this.supportRooms.add(threadId);
    if (this.socket?.connected) this.socket.emit('support:join', threadId);
  }

  leaveSupportThread(threadId: string): void {
    if (!threadId) return;
    this.supportRooms.delete(threadId);
    if (this.socket?.connected) this.socket.emit('support:leave', threadId);
  }

  // Set up event listeners
  private setupEventListeners(): void {
    if (!this.socket) return;

    // Auction state (when joining a room)
    this.socket.on('auction:state', (data: any) => {
      this.emit('auction:state', data);
    });

    // Bid placed event
    this.socket.on(
      'bid:placed',
      (data: {
        bid: Bid;
        amount: number;
        currentPrice: number;
        totalBids: number;
        /** The end after this bid (anti-snipe may have moved it). Older servers don't send it. */
        endTime?: string;
      }) => {
        console.log(
          'Socket: Received bid:placed event from server',
          JSON.stringify(data, null, 2)
        );
        const eventData = {
          auction_id: data.bid.auction_id,
          bid: data.bid,
          current_price: data.currentPrice,
          total_bids: data.totalBids,
          end_time: data.endTime,
        };
        console.log(
          'Socket: Emitting new_bid to local listeners',
          JSON.stringify(eventData, null, 2)
        );
        this.emit('new_bid', eventData);
      }
    );

    // Bid confirmed (for the bidder)
    this.socket.on('bid:confirmed', (data: { bid: Bid }) => {
      this.emit('bid:confirmed', data);
    });

    // Bid error
    this.socket.on('bid:error', (data: { message: string }) => {
      this.emit('bid:error', data);
    });

    // Outbid notification
    this.socket.on(
      'bid:outbid',
      (data: { auctionId: string; newHighestBid: number; message: string }) => {
        this.emit('outbid', {
          auction_id: data.auctionId,
          new_bid: { amount: data.newHighestBid },
        });
      }
    );

    // Auction ended event
    this.socket.on(
      'auction:ended',
      (data: { auctionId: string; winnerId?: string; finalPrice?: number }) => {
        this.emit('auction_ended', {
          auction_id: data.auctionId,
          winner_id: data.winnerId,
        });
      }
    );

    // Auction won notification
    this.socket.on(
      'auction:won',
      (data: { auctionId: string; finalPrice: number; message: string }) => {
        this.emit('auction_won', {
          auction_id: data.auctionId,
        });
      }
    );

    // Auction extended
    this.socket.on(
      'auction:extended',
      (data: {
        auctionId: string;
        newEndTime: Date;
        extendedMinutes: number;
      }) => {
        this.emit('auction:extended', data);
      }
    );

    // Auction ending soon
    this.socket.on(
      'auction:ending_soon',
      (data: { auctionId: string; minutesRemaining: number }) => {
        this.emit('auction:ending_soon', data);
      }
    );

    // Support chat message
    this.socket.on('support:message', (data: unknown) => {
      this.emit('support:message', data);
    });

    // A new alert (the seller's own, or for store staff their store's sales, orders, hub and listings)
    this.socket.on('notification', (data: unknown) => {
      this.emit('notification', data);
    });

    // Generic error
    this.socket.on('error', (data: { message: string }) => {
      // A gone auction is expected (old or bad link); the screen already shows "We can't find that auction".
      if (/not found/i.test(data?.message ?? '')) return;
      console.error('Socket error:', data.message);
    });
  }

  // Subscribe to events
  on<T>(event: string, callback: SocketCallback<T>): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback);

    // Return unsubscribe function
    return () => {
      this.listeners.get(event)?.delete(callback);
    };
  }

  // Emit to local listeners
  private emit<T>(event: string, data: T): void {
    this.listeners.get(event)?.forEach(callback => callback(data));
  }

  // Check if connected
  isConnected(): boolean {
    return this.socket?.connected ?? false;
  }
}

export const socketService = new SocketService();
