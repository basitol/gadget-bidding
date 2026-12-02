import crypto from 'crypto';
import { CookieOptions, Request, Response } from 'express';
import config, { expiryToSeconds } from '../../config';

/**
 * The admin dashboard's session lives in cookies the page can't read (httpOnly), not localStorage.
 * The apps keep Bearer tokens.
 *
 *   gb_admin_at  the access token, Path=/ (API and socket), as long as the token lasts
 *   gb_admin_rt  the refresh token, Path=/api/v1/auth only, 30 days
 *
 * Both are Secure (when deployed or over https), SameSite=Strict and host-only: set by
 * api.gadgetsbidding.com for the dashboard on admin.gadgetsbidding.com (same site). Locally the
 * dashboard goes through the Vite proxy, so it's all one origin.
 *
 * The dashboard asks for cookies with `X-Auth-Mode: cookie` on sign-in (a plain HTML form can't send
 * that header, so a forged sign-in gets no cookies). Changes made with the cookie need
 * `X-CSRF-Token`: an HMAC of the session id the dashboard is given at sign-in (and by GET /auth/csrf).
 * Another site can't read it, and can't send a custom header without passing CORS, which only
 * allows FRONTEND_URL with credentials.
 */

export const ACCESS_COOKIE = 'gb_admin_at';
export const REFRESH_COOKIE = 'gb_admin_rt';
export const AUTH_MODE_HEADER = 'x-auth-mode';
export const CSRF_HEADER = 'x-csrf-token';

const REFRESH_COOKIE_PATH = `/api/${config.apiVersion}/auth`;
const REFRESH_DAYS = 30;

export const CSRF_FAILED = 'Reload the page and try again.';

/** The dashboard asked for its session in cookies. */
export const wantsCookies = (req: Request) => String(req.get(AUTH_MODE_HEADER) ?? '').trim().toLowerCase() === 'cookie';

/** "a=1; b=2" → { a: '1', b: '2' } (first one wins, like browsers send them). */
export const parseCookies = (header?: string | null): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const name = part.slice(0, at).trim();
    if (!name || name in out) continue;
    const raw = part.slice(at + 1).trim().replace(/^"(.*)"$/, '$1');
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
};

export const readCookie = (req: { headers: { cookie?: string } }, name: string): string | undefined =>
  parseCookies(req.headers.cookie)[name] || undefined;

/** The CSRF token for a session: HMAC of its id, so it can't be made without our secret. */
export const csrfTokenFor = (sid: string) =>
  crypto.createHmac('sha256', config.jwt.secret).update(`csrf|${sid}`).digest('base64url');

export const csrfMatches = (sid: string | undefined, given: unknown): boolean => {
  if (!sid || typeof given !== 'string' || !given) return false;
  const a = Buffer.from(csrfTokenFor(sid));
  const b = Buffer.from(given.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export const isMutation = (method: string) => !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());

const base = (req: Request): CookieOptions => ({
  httpOnly: true,
  secure: config.isDeployed || req.secure,
  sameSite: 'strict',
});

const accessSeconds = () => expiryToSeconds(config.jwt.adminAccessExpiry) ?? 15 * 60;

/** After sign-in: both cookies. */
export const setSessionCookies = (req: Request, res: Response, tokens: { access_token: string; refresh_token: string }) => {
  setAccessCookie(req, res, tokens.access_token);
  res.cookie(REFRESH_COOKIE, tokens.refresh_token, {
    ...base(req),
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_DAYS * 24 * 60 * 60 * 1000,
  });
};

/** After a refresh: a new access token. */
export const setAccessCookie = (req: Request, res: Response, accessToken: string) => {
  res.cookie(ACCESS_COOKIE, accessToken, { ...base(req), path: '/', maxAge: accessSeconds() * 1000 });
};

export const clearSessionCookies = (req: Request, res: Response) => {
  res.clearCookie(ACCESS_COOKIE, { ...base(req), path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...base(req), path: REFRESH_COOKIE_PATH });
};

/** Origins allowed to use the cookie session in a browser: the dashboard (FRONTEND_URL), and localhost outside deployments. */
export const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export const cookieOriginAllowed = (origin: string | undefined) => {
  if (!origin) return false;
  if (origin === originOf(config.frontendUrl)) return true;
  return !config.isDeployed && LOCAL_ORIGIN.test(origin);
};
