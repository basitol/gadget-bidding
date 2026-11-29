import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { MONEY_AREAS, type AccessLevel, type AdminArea } from '@gadget-bidding/shared';
import { teamApi, type MyAccount } from '@/api';

/**
 * Who's signed in and what their role allows (Settings › Roles & permissions). Loaded once per
 * session from GET /admin/me and kept for the next visit, so the sidebar doesn't jump. The API is
 * what actually enforces it; this only hides pages someone can't open.
 */

const KEY = 'gb_admin_me';

let cached: MyAccount | null = (() => {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as MyAccount) : null;
  } catch {
    return null;
  }
})();

export const forgetAccess = () => {
  cached = null;
  localStorage.removeItem(KEY);
};

type Ctx = {
  me: MyAccount | null;
  /** True once /admin/me answered this session. */
  ready: boolean;
  level: (area: AdminArea) => AccessLevel;
  /** At least view (or manage) on any of the areas; money areas also need 2-step on. */
  can: (areas: AdminArea | AdminArea[], need?: 'view' | 'manage') => boolean;
  /** Money areas are on for the role but 2-step sign-in is off. */
  needsTwoStep: (areas: AdminArea | AdminArea[]) => boolean;
  refresh: () => Promise<void>;
};

const AccessContext = createContext<Ctx | null>(null);

const list = (a: AdminArea | AdminArea[]) => (Array.isArray(a) ? a : [a]);

export function AccessProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MyAccount | null>(cached);
  const [ready, setReady] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await teamApi.me();
      cached = res.data;
      localStorage.setItem(KEY, JSON.stringify(res.data));
      setMe(res.data);
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    refresh().catch(() => {});
  }, [refresh]);

  const value = useMemo<Ctx>(() => {
    const level = (area: AdminArea): AccessLevel => me?.access?.[area] ?? 'none';
    const allowed = (area: AdminArea, need: 'view' | 'manage') => {
      const l = level(area);
      return need === 'view' ? l !== 'none' : l === 'manage';
    };
    const twoStep = !!me?.two_factor.enabled;
    return {
      me,
      ready,
      level,
      can: (areas, need = 'view') =>
        list(areas).some(a => allowed(a, need) && (twoStep || !MONEY_AREAS.includes(a))),
      needsTwoStep: areas =>
        !twoStep && list(areas).some(a => allowed(a, 'view')) && list(areas).every(a => !allowed(a, 'view') || MONEY_AREAS.includes(a)),
      refresh,
    };
  }, [me, ready, refresh]);

  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

export function useAccess() {
  const ctx = useContext(AccessContext);
  if (!ctx) throw new Error('useAccess needs AccessProvider');
  return ctx;
}
