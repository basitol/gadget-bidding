import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import * as Crypto from 'expo-crypto';
import api from './api';

/**
 * Money POSTs (fund, withdraw, pay, bid, buy-now, missed-payment fee) go through postOnce, which
 * sends an Idempotency-Key header. The server runs a key once; sending the same key again returns
 * the first answer instead of charging, paying or bidding again (backend idempotency.middleware).
 *
 * One key per action: the same URL + body reuses the key while we don't know how the last try
 * ended (timeout, no connection, a proxy error page, or the server saying it's still running), so
 * tapping "Try again" can't pay twice. Once the server has answered, the next tap is a new action
 * with a new key.
 */

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/** After this long an unanswered action is treated as abandoned; the next tap starts afresh. */
const REUSE_FOR_MS = 15 * 60 * 1000;

const unanswered = new Map<string, { key: string; at: number }>();

const keyFor = (action: string): string => {
  const now = Date.now();
  for (const [a, entry] of unanswered) {
    if (now - entry.at > REUSE_FOR_MS) unanswered.delete(a);
  }
  const existing = unanswered.get(action);
  if (existing) return existing.key;
  const key = Crypto.randomUUID();
  unanswered.set(action, { key, at: now });
  return key;
};

/** True when our API answered, so we know how the request ended. */
const answered = (error: unknown): boolean => {
  const res = (error as { response?: { data?: unknown } } | null)?.response;
  if (!res) return false; // timeout or offline: it may have gone through
  const data = res.data as { success?: unknown; code?: unknown } | undefined;
  if (typeof data?.success !== 'boolean') return false; // a gateway error page, not our API
  return data.code !== 'IDEMPOTENCY_IN_PROGRESS'; // the first try is still running
};

/** api.post with an Idempotency-Key that stays the same across retries of one action. */
export const postOnce = async <T = any>(
  url: string,
  body?: unknown,
  config: AxiosRequestConfig = {}
): Promise<AxiosResponse<T>> => {
  const action = `${url} ${JSON.stringify(body ?? null)}`;
  const key = keyFor(action);
  try {
    const response = await api.post<T>(url, body, {
      ...config,
      headers: { ...(config.headers as Record<string, string> | undefined), [IDEMPOTENCY_HEADER]: key },
    });
    unanswered.delete(action);
    return response;
  } catch (error) {
    if (answered(error)) unanswered.delete(action);
    throw error;
  }
};
