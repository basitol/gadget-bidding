/**
 * The dashboard's session lives in cookies the API sets and the page can't read (httpOnly,
 * Secure, SameSite=Strict). The page keeps only who's signed in (for the shell) and the CSRF token
 * it sends as X-CSRF-Token on changes; neither is a credential on its own.
 *
 * Every request goes with `credentials: 'include'` and `X-Auth-Mode: cookie`. Locally the Vite proxy
 * makes the API the same origin; in production admin.gadgetsbidding.com and api.gadgetsbidding.com
 * are the same site.
 */

export const API_BASE = import.meta.env.VITE_API_URL || '/api/v1';

export const AUTH_MODE_HEADERS = { 'X-Auth-Mode': 'cookie' } as const;

const USER_KEY = 'gb_admin_user';
const CSRF_KEY = 'gb_admin_csrf';
/** Where tokens lived before the cookies: cleared so nothing readable is left behind. */
const LEGACY_TOKEN_KEYS = ['gb_admin_token', 'gb_admin_refresh_token'];

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage blocked: the session still works for this page; a reload signs in again.
  }
};

export const forgetLegacyTokens = () => LEGACY_TOKEN_KEYS.forEach(k => write(k, null));
forgetLegacyTokens();

export const getCsrfToken = () => read(CSRF_KEY);
export const setCsrfToken = (token: string | null | undefined) => {
  if (typeof token === 'string' && token) write(CSRF_KEY, token);
};
export const clearCsrfToken = () => write(CSRF_KEY, null);

/** Someone is signed in on this browser (the cookies decide whether it's still good). */
export const hasStoredSession = () => {
  const raw = read(USER_KEY);
  if (!raw) return false;
  try {
    return (JSON.parse(raw) as { role?: string }).role === 'admin';
  } catch {
    return false;
  }
};

const isChange = (method?: string) => !['GET', 'HEAD', 'OPTIONS'].includes((method ?? 'GET').toUpperCase());

/** Headers for a request: the cookie mode, and the CSRF token on changes. */
export const sessionHeaders = (method?: string): Record<string, string> => {
  const csrf = getCsrfToken();
  return { ...AUTH_MODE_HEADERS, ...(isChange(method) && csrf ? { 'X-CSRF-Token': csrf } : {}) };
};

let refreshing: Promise<boolean> | null = null;

/**
 * A new access cookie from the refresh cookie (the API answers 401 once the 15-minute one is gone).
 * One at a time: every request that got a 401 waits for the same refresh.
 */
export const refreshSession = (): Promise<boolean> => {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh-token`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...sessionHeaders('POST') },
        body: '{}',
      });
      if (!res.ok) return false;
      const json = await res.json().catch(() => null);
      setCsrfToken(json?.data?.csrf_token);
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
};

/** The CSRF token again (the stored one was lost or is from another session). */
export const reloadCsrfToken = async (): Promise<boolean> => {
  try {
    const res = await fetch(`${API_BASE}/auth/csrf`, { credentials: 'include', headers: { ...AUTH_MODE_HEADERS } });
    if (!res.ok) return false;
    const json = await res.json().catch(() => null);
    setCsrfToken(json?.data?.csrf_token);
    return !!json?.data?.csrf_token;
  } catch {
    return false;
  }
};
