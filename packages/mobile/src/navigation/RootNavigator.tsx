import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Notifications from 'expo-notifications';
import { View, Text, ActivityIndicator, StyleSheet, Linking } from 'react-native';
import { NavigationContainer, type LinkingOptions } from '@react-navigation/native';
import { navigationRef } from './navigationRef';
import { registerForPush, routeForNotification } from '../services/pushNotifications';
import { AuthNavigator } from './AuthNavigator';
import { BuyerNavigator } from './BuyerNavigator';
import { SellerNavigator } from './SellerNavigator';
import { appLinkPath, routeForAppLink, type AppRoute } from './appLinks';
import { useAuthStore } from '../store';
import { colors } from '../constants';
import { isSellerRole } from '../utils/roles';

export { navigationRef };

/** Store staff and sellers use the seller app (same rule as the navigator choice below). */
const inSellerApp = () => {
  const { interfaceType, user } = useAuthStore.getState();
  if (user?.role === 'staff') return true;
  return (interfaceType ?? (user && isSellerRole(user.role) ? 'seller' : 'buyer')) === 'seller';
};

export const RootNavigator: React.FC = () => {
  const { isAuthenticated, interfaceType, user, checkAuth } = useAuthStore();
  const [initialCheckDone, setInitialCheckDone] = useState(false);
  // A tapped alert or email button may arrive before we're signed in or the navigator is mounted.
  // Links are kept as a path and turned into a screen once we know which app (buyer or seller) is open.
  const pendingRoute = useRef<AppRoute | null>(null);
  const pendingLink = useRef<string | null>(null);

  const openPending = useCallback(() => {
    if (!useAuthStore.getState().isAuthenticated || !navigationRef.isReady()) return;
    const link = pendingLink.current;
    pendingLink.current = null;
    const route = pendingRoute.current ?? (link !== null ? routeForAppLink(link, inSellerApp()) : null);
    pendingRoute.current = null;
    if (route) navigationRef.navigate(route.name, route.params as object | undefined);
  }, []);

  /** Our own links (email buttons, shared auctions) are opened here; anything else goes to React Navigation. */
  const takeAppLink = useCallback(
    (url: string | null): boolean => {
      const path = url ? appLinkPath(url) : null;
      if (path === null || path === 'wallet/verify' || path === '') return false;
      pendingLink.current = path;
      pendingRoute.current = null;
      openPending();
      return true;
    },
    [openPending]
  );

  const linking = useMemo<LinkingOptions<Record<string, object | undefined>>>(
    () => ({
      prefixes: ['gadgetbid://'],
      config: {
        screens: {
          // Payment callback page redirects to gadgetbid://wallet/verify?reference=...
          Wallet: 'wallet/verify',
        },
      },
      async getInitialURL() {
        const url = await Linking.getInitialURL();
        return takeAppLink(url) ? null : url;
      },
      subscribe(listener) {
        const sub = Linking.addEventListener('url', ({ url }) => {
          if (!takeAppLink(url)) listener(url);
        });
        return () => sub.remove();
      },
    }),
    [takeAppLink]
  );

  const handleResponse = useCallback(
    (response: Notifications.NotificationResponse | null) => {
      if (!response) return;
      pendingLink.current = null;
      pendingRoute.current = routeForNotification(
        response.notification.request.content.data as Record<string, unknown>
      );
      openPending();
    },
    [openPending]
  );

  // Alert tapped while the app is running, and the one that launched it from closed.
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener(handleResponse);
    Notifications.getLastNotificationResponseAsync().then(handleResponse).catch(() => {});
    return () => sub.remove();
  }, [handleResponse]);

  // Signed in: refresh this device's push token (it can change), without prompting.
  useEffect(() => {
    if (!isAuthenticated) return;
    registerForPush({ ask: false });
    openPending();
  }, [isAuthenticated, openPending]);

  useEffect(() => {
    const initAuth = async () => {
      await checkAuth();
      setInitialCheckDone(true);
    };
    initAuth();
  }, []);

  // Only block on the initial auth check. Per-action loading (login/register)
  // is handled by the buttons themselves — gating here would unmount the
  // navigator and reset the stack back to the initial route.
  if (!initialCheckDone) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={styles.loadingText}>Loading...</Text>
      </View>
    );
  }

  const resolvedInterface =
    interfaceType ?? (user && isSellerRole(user.role) ? 'seller' : 'buyer');

  return (
    <NavigationContainer ref={navigationRef} linking={linking} onReady={openPending}>
      {isAuthenticated ? (
        // Store staff run the store in the seller app; owner-only items are greyed for them.
        user?.role === 'staff' || resolvedInterface === 'seller' ? (
          <SellerNavigator />
        ) : (
          <BuyerNavigator />
        )
      ) : (
        <AuthNavigator />
      )}
    </NavigationContainer>
  );
};

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  loadingText: {
    color: colors.textSecondary,
    fontSize: 14,
    marginTop: 16,
  },
});
