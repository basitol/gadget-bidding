import { useCallback, useRef } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { socketService } from '../services/socket.service';

/** Alerts that land together (a sale and its hub update) cause one reload, this long after the first. */
const SETTLE_MS = 1500;

/**
 * Runs `onAlert` when a new alert arrives over the live connection while this screen is in view:
 * the seller's own, or for store staff their store's sales, orders, hub and listing alerts (they
 * join the store's room on the server). Connects the socket if nothing else has yet.
 */
export const useLiveAlerts = (onAlert: () => void) => {
  const latest = useRef(onAlert);
  latest.current = onAlert;

  useFocusEffect(
    useCallback(() => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      socketService.connect().catch(() => {});
      const off = socketService.on('notification', () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          latest.current();
        }, SETTLE_MS);
      });
      return () => {
        off();
        if (timer) clearTimeout(timer);
      };
    }, [])
  );
};
