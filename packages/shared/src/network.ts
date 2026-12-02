/**
 * When the app sends a failed request again (mobile services/api.ts). Only reads (GET / HEAD) are
 * retried: sending a POST again could pay or bid twice (money POSTs have idempotency keys and
 * their own "try again" instead). Retried: no answer at all (offline, timeout, connection reset)
 * and server errors (5xx). Never a 4xx (the request itself is wrong, or not allowed), a cancelled
 * request, or the maintenance 503 (the app shows the maintenance screen instead).
 */

/** At most this many extra tries per read. */
export const GET_RETRY_LIMIT = 2;

export type RetryInput = {
  method?: string;
  /** HTTP status, or undefined when no answer came back. */
  status?: number;
  /** The HTTP client's error code (axios: ECONNABORTED, ERR_NETWORK, ERR_CANCELED, …). */
  code?: string;
  /** The `code` in our API's error body (e.g. MAINTENANCE). */
  serverCode?: string;
  /** Tries already made after the first. */
  attempt: number;
};

export function shouldRetryRequest(r: RetryInput): boolean {
  const method = (r.method || 'get').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (r.attempt >= GET_RETRY_LIMIT) return false;
  if (r.code === 'ERR_CANCELED') return false;
  if (r.status === undefined || r.status === 0) return true;
  if (r.serverCode === 'MAINTENANCE' || r.serverCode === 'APP_UPDATE_REQUIRED') return false;
  // 501 / 505: the server can't do it at all; trying again won't help.
  return r.status >= 500 && r.status <= 599 && r.status !== 501 && r.status !== 505;
}

/** Wait before try `attempt + 1`: about 0.5 s, then 1.5 s, give or take a quarter (so phones don't retry in step). */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = 500 * 3 ** Math.max(0, attempt);
  return Math.round(base * (0.75 + random() * 0.5));
}
