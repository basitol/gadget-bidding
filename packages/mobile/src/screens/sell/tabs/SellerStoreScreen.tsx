import React, { useCallback, useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert, RefreshControl } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { LinearGradient } from 'expo-linear-gradient';
import { G, GlassScreen, GlassHeader, GlassCard, SectionLabel, MenuRow } from '../../../components/glass';
import { fonts } from '../../../constants';
import { useAuthStore } from '../../../store';
import { useIsStoreStaff, OWNER_ONLY } from '../../../hooks';
import { useReloadOnReconnect } from '../../../store/networkStore';
import { useToastStore } from '../../../store/toastStore';
import { sellerStoreService, SellerStore, monthYear } from '../../../services/sellerStore.service';
import { authService, meService } from '../../../services';
import { useConfirmItsYou } from '../../../components/auth/ConfirmItsYou';
import type { TwoFactorStatus } from '../../../services/auth.service';
import { TINT } from '../onboarding/kit';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Store › 2-step sign-in row: on or off, how, and a nudge when backup codes run low. */
const twoStepLine = (t: TwoFactorStatus | null) => {
  if (!t) return null;
  if (!t.enabled || !t.method) return 'Off · needed before your first payout';
  if (t.method === 'totp') {
    const left = t.backup_codes_left;
    if (t.backup_codes_total !== undefined && left !== undefined && left <= 2) {
      if (t.backup_codes_total === 0) return 'On · no backup codes yet';
      return left ? `On · only ${plural(left, 'backup code')} left` : 'On · no backup codes left';
    }
    return 'On · authenticator app';
  }
  return t.method === 'sms' ? 'On · text message' : 'On · emailed code';
};

/** Status chip: tint + dark text, always a word (design guide › Chips). */
const StoreChip: React.FC<{ label: string; tone: { bg: string; text: string } }> = ({ label, tone }) => (
  <View style={[styles.chip, { backgroundColor: tone.bg }]}>
    <Text style={[styles.chipText, { color: tone.text }]}>{label}</Text>
  </View>
);

const Stat: React.FC<{ value: string; label: string }> = ({ value, label }) => (
  <View style={styles.stat} accessible accessibilityLabel={`${value} ${label}`}>
    <Text style={styles.statValue}>{value}</Text>
    <Text style={styles.statLabel}>{label}</Text>
  </View>
);

/** Seller tab: the store card, the store's settings, and the account. */
export const SellerStoreScreen: React.FC<{ navigation: any }> = ({ navigation }) => {
  const { logout, user } = useAuthStore();
  const staff = useIsStoreStaff();
  const [s, setS] = useState<SellerStore | null>(null);
  const [twoStep, setTwoStep] = useState<TwoFactorStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const loaded = useRef(false);
  const { confirm, sheet } = useConfirmItsYou();

  const load = useCallback(async () => {
    // The 2-step row only needs a word; it stays plain if this fails. Staff can't open the owner's
    // 2-step (the server refuses and audits it), so don't ask.
    if (!staff) {
      authService
        .getTwoFactor()
        .then(setTwoStep)
        .catch(() => undefined);
    }
    try {
      setS(await sellerStoreService.overview());
      loaded.current = true;
    } catch (e) {
      // Once loaded, keep what's shown; the first time, say so (rows fall back to plain subtitles).
      if (!loaded.current) useToastStore.getState().show(e instanceof Error ? e.message : "Couldn't load your store", 'error');
    }
  }, [staff]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );
  useReloadOnReconnect(load);

  const confirmLogout = () =>
    Alert.alert('Log out?', `You'll need your ${staff ? '' : 'business '}email and password to log back in.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log out', style: 'destructive', onPress: () => logout() },
    ]);

  // Same as a buyer's Privacy & your data › Delete my account; the server refuses while a sale,
  // payout, case or listing is still going and says which.
  const deleteAccount = () =>
    Alert.alert(
      'Delete your account?',
      "We remove your name, business and contact details, payout account and documents, delete your store staff's accounts, then sign you out. Past sales stay on record without your name. This can't be undone.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete my account',
          style: 'destructive',
          onPress: async () => {
            const token = await confirm('to delete your account');
            if (!token) return;
            setDeleting(true);
            try {
              await meService.deleteAccount(token);
              useToastStore.getState().show('Your account is deleted.', 'success');
              await logout();
            } catch (e) {
              Alert.alert("We can't delete your account yet", e instanceof Error ? e.message : 'Try again in a minute.');
            } finally {
              setDeleting(false);
            }
          },
        },
      ]
    );

  const meta = s ? [s.shop_line, `Since ${monthYear(s.since)}`].filter(Boolean).join(' · ') : null;
  const docs = s?.documents;
  const docsSub = docs
    ? docs.needs_update
      ? `${docs.needs_update} ${docs.needs_update === 1 ? 'needs' : 'need'} updating`
      : docs.missing
        ? `${docs.missing} to upload`
        : docs.in_review
          ? `${docs.in_review} with our team`
          : 'All accepted'
    : null;

  return (
    <GlassScreen>
      <GlassHeader title="Store" />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={G.blue}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
      >
        <GlassCard style={styles.card}>
          <LinearGradient
            colors={['rgba(79,123,255,0.30)', 'rgba(155,135,245,0.34)']}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={styles.banner}
          />
          <View style={styles.body}>
            <View style={styles.tile}>
              <Text style={styles.tileText}>{s?.initials ?? ''}</Text>
            </View>
            <Text style={styles.name} accessibilityRole="header" numberOfLines={2}>
              {s ? s.business_name || 'Your store' : ' '}
            </Text>
            {meta ? <Text style={styles.meta}>{meta}</Text> : null}
            {s && (s.badges.verified_business || s.badges.cac_registered || s.badges.top_seller) ? (
              <View style={styles.chips}>
                {s.badges.verified_business ? <StoreChip label="Verified business" tone={TINT.blue} /> : null}
                {s.badges.cac_registered ? <StoreChip label="CAC registered" tone={TINT.violet} /> : null}
                {s.badges.top_seller ? <StoreChip label="Top seller" tone={TINT.green} /> : null}
              </View>
            ) : null}
            <View style={styles.line} />
            <View style={styles.stats}>
              {/* A sale = delivered, paid and not refunded; Home counts the same over the last 30 days. */}
              <Stat
                value={s ? s.stats.sales.toLocaleString('en-NG') : '–'}
                label={`${s?.stats.sales === 1 ? 'Sale' : 'Sales'} · all time`}
              />
              <Stat value={s?.stats.rating != null ? s.stats.rating.toFixed(1) : '–'} label="Rating" />
              <Stat
                value={s?.stats.passed_checks_percent != null ? `${s.stats.passed_checks_percent}%` : '–'}
                label="Passed checks"
              />
            </View>
          </View>
        </GlassCard>

        <SectionLabel plain>Store</SectionLabel>
        <GlassCard style={styles.group}>
          <MenuRow
            icon="storefront-outline"
            title="Store details"
            subtitle="Shop, phone, about, hours"
            onPress={() => navigation.navigate('StoreDetails')}
          />
          <MenuRow
            icon="star-outline"
            title="Reviews"
            subtitle={
              s
                ? s.stats.rating_count && s.stats.rating != null
                  ? `${s.stats.rating.toFixed(1)} from ${plural(s.stats.rating_count, 'buyer')}`
                  : 'No reviews yet'
                : null
            }
            onPress={() => navigation.navigate('StoreReviews')}
          />
          <MenuRow
            icon="card-outline"
            title="Payout account"
            subtitle={
              staff
                ? OWNER_ONLY
                : s
                  ? s.payout_account
                    ? `${s.payout_account.bank_name} ending ${s.payout_account.account_number_last4}`
                    : 'Add your payout account'
                  : null
            }
            onPress={() => navigation.navigate('PayoutAccount')}
            disabled={staff}
          />
          <MenuRow
            icon="people-outline"
            title="Store staff"
            subtitle={
              staff
                ? OWNER_ONLY
                : s
                  ? s.staff_count
                    ? `${s.staff_count} ${s.staff_count === 1 ? 'person helps' : 'people help'} run your store`
                    : 'Add people who help run your store'
                  : null
            }
            onPress={() => navigation.navigate('StoreStaff')}
            disabled={staff}
          />
          <MenuRow
            icon="stats-chart-outline"
            title="Sales insights"
            subtitle={staff ? OWNER_ONLY : 'Views, bids and earnings'}
            onPress={() => navigation.navigate('SalesInsights')}
            disabled={staff}
          />
          <MenuRow
            icon="document-text-outline"
            title="Business documents"
            subtitle={staff ? OWNER_ONLY : docsSub}
            onPress={() => navigation.navigate('BusinessDocuments')}
            disabled={staff}
            last
          />
        </GlassCard>

        <SectionLabel plain>Account</SectionLabel>
        <GlassCard style={styles.group}>
          {staff ? (
            <MenuRow
              icon="id-card-outline"
              title="Your hub pass"
              subtitle="Your hub code, drop-offs and collections"
              onPress={() => navigation.navigate('StaffHubPass')}
            />
          ) : null}
          <MenuRow
            icon="shield-checkmark-outline"
            title="2-step sign-in"
            subtitle={staff ? OWNER_ONLY : twoStepLine(twoStep)}
            onPress={() => navigation.navigate('TwoStep')}
            disabled={staff}
          />
          <MenuRow
            icon="notifications-outline"
            title="Notifications"
            subtitle={staff ? OWNER_ONLY : 'Sales, bids, payouts'}
            onPress={() => navigation.navigate('SellerNotificationSettings')}
            disabled={staff}
          />
          <MenuRow
            icon="help-circle-outline"
            title="Help for sellers"
            subtitle="Fees, hub drop-off, disputes"
            onPress={() => navigation.navigate('SellerHelp')}
          />
          <MenuRow
            icon="document-outline"
            title="Seller agreement & privacy"
            onPress={() => navigation.navigate('SellerAgreement')}
          />
          <MenuRow
            icon="close-circle-outline"
            title={staff ? 'Close the store' : 'Close my store'}
            subtitle={staff ? OWNER_ONLY : 'Stop selling on Gadgets Bidding'}
            onPress={() => navigation.navigate('CloseStore')}
            disabled={staff}
          />
          <MenuRow
            icon="trash-outline"
            title="Delete my account"
            subtitle={staff ? OWNER_ONLY : deleting ? 'Deleting…' : 'Remove your details for good'}
            onPress={deleteAccount}
            disabled={staff || deleting}
          />
          <MenuRow icon="log-out-outline" title="Log out" danger onPress={confirmLogout} last />
        </GlassCard>

        <Text style={styles.footnote}>
          {staff
            ? `You're signed in as store staff${user?.full_name ? ` (${user.full_name})` : ''}. You can list, manage orders and the hub, and reply to cases. Money, 2-step, the team and closing the store stay with the owner.`
            : "Seller accounts can't bid or buy. To shop, sign up for a separate buyer account."}
        </Text>
      </ScrollView>
      {sheet}
    </GlassScreen>
  );
};

const styles = StyleSheet.create({
  // Room for the floating tab bar.
  content: { paddingHorizontal: 20, paddingTop: 4, paddingBottom: 120 },
  card: { overflow: 'hidden', marginBottom: 24 },
  banner: { height: 84 },
  body: { paddingHorizontal: 16, paddingBottom: 16 },
  tile: {
    width: 64,
    height: 64,
    borderRadius: 16,
    marginTop: -32,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: 'rgba(28,31,42,0.05)',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#141C3C',
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  tileText: { color: G.blue, fontSize: 22, fontFamily: fonts.medium },
  name: { color: G.ink, fontSize: 19, letterSpacing: -0.2, fontFamily: fonts.medium, marginTop: 12 },
  meta: { color: G.muted, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  chip: { height: 30, paddingHorizontal: 10, borderRadius: 9, justifyContent: 'center' },
  chipText: { fontSize: 13, fontFamily: fonts.medium },
  line: { height: 1, backgroundColor: 'rgba(28,31,42,0.06)', marginTop: 16 },
  stats: { flexDirection: 'row', marginTop: 12 },
  stat: { flex: 1 },
  statValue: { color: G.ink, fontSize: 19, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },
  statLabel: { color: G.muted, fontSize: 13, fontFamily: fonts.regular, marginTop: 2 },
  group: { marginBottom: 24, overflow: 'hidden' },
  footnote: { color: G.muted, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, textAlign: 'center', paddingHorizontal: 12 },
});
