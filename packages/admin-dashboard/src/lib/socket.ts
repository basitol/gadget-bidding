import { io, Socket } from 'socket.io-client';
import { hasStoredSession, refreshSession } from '@/lib/session';

/**
 * Live updates for the dashboard. The socket signs in with the session cookie (httpOnly, sent by the
 * browser on the handshake), not a token the page holds. Locally it goes through the Vite proxy (same
 * origin); in production VITE_SOCKET_URL is the API (same site).
 */
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || (typeof window !== 'undefined' ? window.location.origin : '');

/** What the server says when the handshake's session is missing or out of date. */
const SIGN_IN_ERRORS = new Set(['Authentication required', 'Token expired', 'Invalid token']);
const MAX_REFRESHES = 3;

let socket: Socket | null = null;
let refreshes = 0;

export function connectAdminSocket(): Socket | null {
  if (!hasStoredSession()) return null;

  if (socket?.connected) return socket;

  if (socket) {
    socket.connect();
    return socket;
  }

  socket = io(SOCKET_URL, {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    autoConnect: true,
  });

  socket.on('connect', () => {
    refreshes = 0;
  });
  // The 15-minute access cookie ran out before a (re)connect: refresh it, then try again.
  socket.on('connect_error', (error: Error) => {
    if (!SIGN_IN_ERRORS.has(error.message) || refreshes >= MAX_REFRESHES) return;
    refreshes += 1;
    void refreshSession().then(ok => {
      if (ok && socket && !socket.connected) socket.connect();
    });
  });

  return socket;
}

export function getAdminSocket() {
  return socket;
}

export function joinSupportThread(threadId: string) {
  const s = connectAdminSocket();
  if (!s || !threadId) return;
  if (s.connected) {
    s.emit('support:join', threadId);
  } else {
    s.once('connect', () => s.emit('support:join', threadId));
  }
}

export function leaveSupportThread(threadId: string) {
  if (socket?.connected && threadId) {
    socket.emit('support:leave', threadId);
  }
}

export function disconnectAdminSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}
