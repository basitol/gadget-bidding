import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { API_BASE_URL } from '../constants/config';

/**
 * "You're offline" without a native network module: an API call that gets no response at all
 * marks us offline, and a cheap health ping every few seconds brings us back.
 */
interface NetworkState {
  offline: boolean;
  checking: boolean;
  /** The buyer tab bar is on screen and shows the offline screen above itself (tabs stay usable). */
  tabsShowOffline: boolean;
  markOffline: () => void;
  markOnline: () => void;
  check: () => Promise<boolean>;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let attempt = 0;
/** 5 s, 10 s, 20 s, then every 30 s while offline: cheap on data and battery. */
const nextDelay = () => Math.min(30_000, 5000 * 2 ** attempt++);

/** The server's bare liveness URL (no database or Redis work, never rate limited). */
const HEALTHZ_URL = `${API_BASE_URL.replace(/\/api\/v\d+\/?$/, '')}/healthz`;

/**
 * Any HTTP answer means the network and server are reachable (a slow 3G radio needs the
 * longer timeout). Only "no answer at all" counts as offline.
 */
const ping = async () => {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10_000);
  try {
    await fetch(HEALTHZ_URL, { signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
};

export const useNetworkStore = create<NetworkState>((set, get) => ({
  offline: false,
  checking: false,
  tabsShowOffline: false,
  markOffline: () => {
    if (get().offline) return;
    set({ offline: true });
    attempt = 0;
    const loop = () => {
      timer = setTimeout(async () => {
        timer = null;
        if (!get().offline) return;
        const ok = await get().check();
        if (!ok && get().offline) loop();
      }, nextDelay());
    };
    if (!timer) loop();
  },
  markOnline: () => {
    if (timer) clearTimeout(timer);
    timer = null;
    attempt = 0;
    if (get().offline) set({ offline: false });
  },
  check: async () => {
    set({ checking: true });
    const ok = await ping();
    set({ checking: false });
    if (ok) get().markOnline();
    return ok;
  },
}));

/**
 * Run `reload` when the app comes back online, for screens that tried to load while offline
 * (they stay on screen under the offline view and would otherwise show empty values).
 */
export const useReloadOnReconnect = (reload: () => void) => {
  const offline = useNetworkStore(s => s.offline);
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && !offline) reload();
    wasOffline.current = offline;
  }, [offline, reload]);
};
