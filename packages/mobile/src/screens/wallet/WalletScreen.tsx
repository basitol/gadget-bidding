import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  RefreshControl,
  Modal,
  StyleSheet,
  ActivityIndicator,
  AppState,
  Linking,
  StyleProp,
  ViewStyle,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { WebView } from 'react-native-webview';
import {
  G,
  GlassScreen,
  GlassHeader,
  GlassCard,
  SectionLabel,
  PrimaryButton,
  SecondaryButton,
  TextButton,
} from '../../components/glass';
import { SkeletonGroup, Bone } from '../../components/glass/Skeleton';
import { BottomSheet } from '../../components/motion';
import { fonts } from '../../constants';
import { useIsTabRoot } from '../../hooks';
import { useAuthStore, useWalletStore } from '../../store';
import { walletService, payoutService, PayoutError, withdrawalService } from '../../services';
import type { PayoutAccountState } from '../../services';
import { formatCurrency, getTransactionTypeLabel, getTransactionStatusLabel } from '../../utils';
import type { WalletTransaction } from '../../types';
import { useToastStore } from '../../store/toastStore';
import { TINT } from '../sell/onboarding/kit';

/**
 * Wallet (route 'Wallet', buyer and seller stacks): what's available, add money with Paystack,
 * withdraw to the bank, and every wallet movement.
 *  - Available = balance − held (₦1,000 per auction bid on, back when it ends).
 *  - Add money: Paystack in a web view; we verify the reference when Paystack redirects to
 *    /wallet/verify, on focus and when the app comes back (Paystack can take a few seconds).
 *  - Withdraw (POST /wallet/withdraw, same call for both): buyers to a bank account in their own
 *    name (WithdrawalAccount) with 2-step on; sellers to their payout account with 2-step on.
 * Fund and withdraw go through postOnce (Idempotency-Key) in their services.
 */

const FUND_MIN = 100;
const WITHDRAW_MIN = 1000;
const QUICK_AMOUNTS = [1000, 5000, 10000, 20000, 50000];
/** Money coming into the wallet (or back to available); everything else goes out. */
const MONEY_IN = ['deposit', 'sale', 'sale_credit', 'bid_release', 'refund'];

const TX_ICON: Record<string, keyof typeof Ionicons.glyphMap> = {
  deposit: 'add-circle-outline',
  withdrawal: 'arrow-up-circle-outline',
  bid_hold: 'lock-closed-outline',
  bid_release: 'lock-open-outline',
  bid_charge: 'trophy-outline',
  purchase: 'bag-handle-outline',
  sale: 'storefront-outline',
  sale_credit: 'storefront-outline',
  refund: 'return-up-back-outline',
  fee: 'receipt-outline',
};

const toast = (msg: string, type: 'success' | 'error' | 'info' = 'success') =>
  useToastStore.getState().show(msg, type);
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const digitsOnly = (t: string) => t.replace(/\D/g, '').slice(0, 9);

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const clock = (d: Date) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase();
const fullDay = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
/** "Today · 6:00 pm" / "Yesterday · 6:00 pm" / "Nov 24, 2026 · 6:00 pm" (design guide › Dates). */
const when = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  if (sameDay(d, now)) return `Today · ${clock(d)}`;
  if (sameDay(d, new Date(now.getTime() - 86_400_000))) return `Yesterday · ${clock(d)}`;
  return `${fullDay(d)} · ${clock(d)}`;
};

/** Status chips for anything not finished: tint + dark text. */
const TX_STATUS: Record<string, { bg: string; text: string }> = {
  pending: { bg: TINT.blue.bg, text: TINT.blue.text },
  failed: { bg: TINT.red.bg, text: TINT.red.text },
};

export const WalletScreen: React.FC<{ route?: any }> = ({ route }) => {
  const navigation = useNavigation<any>();
  const isTabRoot = useIsTabRoot();

  const {
    wallet,
    transactions,
    isLoading,
    isRefreshing,
    error: walletError,
    pagination,
    fetchWallet,
    fetchTransactions,
    loadMoreTransactions,
    refreshWallet,
  } = useWalletStore();
  const userEmail = useAuthStore(state => state.user?.email);
  // Sellers are paid to their saved payout account, once they have one and 2-step sign-in is on.
  const isSeller = useAuthStore(state => state.user?.role === 'seller');
  // Buyers: to their bank account in their own name, with 2-step sign-in on (same withdraw call).
  const isBuyer = useAuthStore(state => state.user?.role === 'bidder');
  const paysOut = isSeller || isBuyer;

  const balance = wallet?.balance || 0;
  const held = wallet?.held_balance || 0;
  const available = balance - held;

  const [loaded, setLoaded] = useState(false);

  /* ---------------- Add money ---------------- */
  const [fundOpen, setFundOpen] = useState(false);
  const [fundAmount, setFundAmount] = useState('');
  const [fundError, setFundError] = useState<string | null>(null);
  const [funding, setFunding] = useState(false);
  const [paymentUrl, setPaymentUrl] = useState<string | null>(null);
  const [showPaymentWebView, setShowPaymentWebView] = useState(false);
  const [isPaymentLoading, setIsPaymentLoading] = useState(false);
  const isVerifyingRef = useRef(false);
  const pendingDepositRef = useRef<string | null>(null);
  const verifyRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Paystack is ready: show it once the Add money sheet has gone (iOS shows one modal at a time). */
  const checkoutReadyRef = useRef(false);

  /* ---------------- Withdraw ---------------- */
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [payout, setPayout] = useState<PayoutAccountState | null>(null);
  const [payoutLoadError, setPayoutLoadError] = useState<string | null>(null);
  const [buyerWithdraw, setBuyerWithdraw] = useState<{ open: boolean; min: number; pausedUntil: string | null } | null>(
    null
  );
  const accountRoute = isSeller ? 'PayoutAccount' : 'WithdrawalAccount';
  const twoStepRoute = isSeller ? 'TwoStepSetup' : 'Security';
  const withdrawMin = isBuyer ? (buyerWithdraw?.min ?? WITHDRAW_MIN) : WITHDRAW_MIN;

  const loadPayout = useCallback(async () => {
    setPayoutLoadError(null);
    try {
      if (isSeller) {
        setPayout(await payoutService.get());
      } else {
        const w = await withdrawalService.get();
        setPayout({ account: w.account, business_name: null, two_step_enabled: w.two_step_enabled });
        setBuyerWithdraw({ open: w.open, min: w.min_amount, pausedUntil: w.withdrawals_paused_until });
      }
    } catch (error) {
      setPayoutLoadError(
        errText(error, isSeller ? "We couldn't load your payout account. Try again." : "We couldn't load your bank account. Try again.")
      );
    }
  }, [isSeller]);

  // Back from adding the account or turning on 2-step: show the up-to-date state.
  useFocusEffect(
    useCallback(() => {
      if (paysOut) loadPayout();
    }, [paysOut, loadPayout])
  );

  const loadData = useCallback(async () => {
    await Promise.all([fetchWallet(), fetchTransactions()]);
    setLoaded(true);
  }, [fetchWallet, fetchTransactions]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  /* ---------------- Paystack verification ---------------- */

  const clearVerifyRetry = useCallback(() => {
    if (verifyRetryRef.current) {
      clearTimeout(verifyRetryRef.current);
      verifyRetryRef.current = null;
    }
  }, []);

  const attemptVerify = useCallback(
    async (reference: string, attempt = 1) => {
      if (!reference || isVerifyingRef.current) return;
      isVerifyingRef.current = true;
      try {
        const res = await walletService.verifyDeposit(reference);
        if (res.data) {
          pendingDepositRef.current = null;
          clearVerifyRetry();
          await refreshWallet();
          toast('Money added to your wallet.');
        }
      } catch {
        // Paystack can take a few seconds to finalize. Keep retrying so a
        // premature check never strands a completed payment.
        if (attempt < 8) {
          const delay = Math.min(2000 * attempt, 10000);
          verifyRetryRef.current = setTimeout(() => {
            verifyRetryRef.current = null;
            attemptVerify(reference, attempt + 1);
          }, delay);
        }
      } finally {
        isVerifyingRef.current = false;
      }
    },
    [clearVerifyRetry, refreshWallet]
  );

  const startVerification = useCallback(
    (reference: string) => {
      pendingDepositRef.current = reference;
      clearVerifyRetry();
      attemptVerify(reference, 1);
    },
    [attemptVerify, clearVerifyRetry]
  );

  useFocusEffect(
    useCallback(() => {
      const ref = pendingDepositRef.current;
      if (ref) attemptVerify(ref, 1);
    }, [attemptVerify])
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') {
        const ref = pendingDepositRef.current;
        if (ref) attemptVerify(ref, 1);
      }
    });
    return () => sub.remove();
  }, [attemptVerify]);

  // Opened from Paystack's redirect (gadgetbid://wallet/verify?reference=…).
  useEffect(() => {
    const ref = route?.params?.reference;
    if (ref) startVerification(ref);
  }, [route?.params, startVerification]);

  useEffect(() => () => clearVerifyRetry(), [clearVerifyRetry]);

  const closePaymentWebView = () => {
    setShowPaymentWebView(false);
    setPaymentUrl(null);
    setIsPaymentLoading(false);
  };

  const handleShouldStartLoad = (request: { url?: string }): boolean => {
    const { url } = request;
    if (!url) return true;

    if (url.startsWith('gadgetbid://')) {
      closePaymentWebView();
      Linking.openURL(url).catch(() => {
        // Ignore if the app cannot open the URL immediately.
      });
      return false;
    }

    if (url.includes('/wallet/verify')) {
      try {
        const reference = new URL(url).searchParams.get('reference');
        if (reference) {
          closePaymentWebView();
          startVerification(reference);
          return false;
        }
      } catch {
        // If URL parsing fails, continue loading normally.
      }
    }

    return true;
  };

  const openFund = () => {
    setFundError(null);
    setFundOpen(true);
  };

  const fundCheck = (value: string) => {
    const amount = parseInt(value, 10);
    return isNaN(amount) || amount < FUND_MIN ? `Add at least ${formatCurrency(FUND_MIN)}.` : null;
  };

  const handleFund = async () => {
    const problem = fundCheck(fundAmount);
    if (problem) {
      setFundError(problem);
      return;
    }
    if (!userEmail) return; // the sheet says why
    const amount = parseInt(fundAmount, 10);

    setFunding(true);
    try {
      const response = await walletService.initiateDeposit({
        amount,
        payment_method: 'paystack',
        email: userEmail,
      });

      setFundOpen(false);
      setFundAmount('');

      if (response.data.authorization_url) {
        pendingDepositRef.current = response.data.reference;
        clearVerifyRetry();
        setPaymentUrl(response.data.authorization_url);
        checkoutReadyRef.current = true; // opened by the sheet's onClosed
      }
    } catch (error) {
      toast(errText(error, "We couldn't open Paystack. Try again."), 'error');
    } finally {
      setFunding(false);
    }
  };

  /* ---------------- Withdraw ---------------- */

  const openWithdraw = () => {
    setWithdrawError(null);
    setWithdrawOpen(true);
    if (paysOut) loadPayout();
  };

  const goFix = (to: string) => {
    setWithdrawOpen(false);
    navigation.navigate(to);
  };

  const withdrawCheck = (value: string) => {
    const amount = parseInt(value, 10);
    if (isNaN(amount) || amount < withdrawMin) return `Withdraw at least ${formatCurrency(withdrawMin)}.`;
    if (amount > available) return `You can withdraw up to ${formatCurrency(available)}.`;
    return null;
  };

  const handleWithdraw = async () => {
    const problem = withdrawCheck(withdrawAmount);
    if (problem) {
      setWithdrawError(problem);
      return;
    }
    if (!paysOut) return;
    const amount = parseInt(withdrawAmount, 10);

    setSending(true);
    try {
      const { payout: sent, message } = await payoutService.withdraw(amount);
      setWithdrawOpen(false);
      setWithdrawAmount('');
      toast(
        message || `On its way to ${sent.payout_account.bank_name} ••••${sent.payout_account.account_number_last4}.`
      );
      await refreshWallet();
    } catch (error) {
      const code = error instanceof PayoutError ? error.code : undefined;
      if (code === 'PAYOUT_ACCOUNT_REQUIRED' || code === 'WITHDRAWAL_ACCOUNT_REQUIRED' || code === 'TWO_STEP_REQUIRED') {
        await loadPayout(); // the sheet now shows what's missing
      } else {
        toast(errText(error, "We couldn't send your money. Try again."), 'error');
        if (code === 'PAYOUT_NOT_SENT') refreshWallet();
      }
    } finally {
      setSending(false);
    }
  };

  /* ---------------- Render ---------------- */

  const canGoBack = !isTabRoot && navigation.canGoBack();
  const heroNote = isSeller
    ? 'Money in your wallet. Withdraw it to your payout account.'
    : held > 0
      ? `${formatCurrency(held)} is held for your bids until their auctions end.`
      : 'Each auction you bid on holds ₦1,000 until it ends.';

  const renderTransaction = (item: WalletTransaction, last: boolean) => {
    const type = item.transaction_type || item.type || 'deposit';
    const status = item.status || 'pending';
    const into = MONEY_IN.includes(type);
    const amount = `${into ? '+' : '−'}${formatCurrency(item.amount)}`;
    const title = getTransactionTypeLabel(type);
    const chip = TX_STATUS[status];
    const statusLabel = getTransactionStatusLabel(status);
    return (
      <View
        key={item.id}
        style={[styles.row, !last && styles.rowLine]}
        accessible
        accessibilityLabel={`${title}, ${amount}, ${when(item.created_at)}${chip ? `, ${statusLabel}` : ''}`}
      >
        <View style={styles.txTile}>
          <Ionicons name={TX_ICON[type] ?? 'swap-horizontal-outline'} size={19} color={G.slate} />
        </View>
        <View style={styles.flex}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {title}
          </Text>
          <Text style={styles.caption}>{when(item.created_at)}</Text>
        </View>
        <View style={styles.rowRight}>
          <Text style={styles.amount}>{amount}</Text>
          {chip ? (
            <View style={[styles.chip, { backgroundColor: chip.bg }]}>
              <Text style={[styles.chipText, { color: chip.text }]}>{statusLabel}</Text>
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <GlassScreen>
      <GlassHeader title="Wallet" onBack={canGoBack ? () => navigation.goBack() : undefined} />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={isRefreshing} onRefresh={refreshWallet} tintColor={G.blue} />}
      >
        {!wallet ? (
          walletError && !isLoading ? (
            <GlassCard style={styles.hero}>
              <Text style={styles.body}>We couldn't load your wallet.</Text>
              <SecondaryButton label="Try again" onPress={loadData} style={styles.heroActionsTop} />
            </GlassCard>
          ) : (
            <WalletSkeleton />
          )
        ) : (
          <>
            <GlassCard style={styles.hero}>
              <Text style={styles.heroLabel}>{isSeller ? 'Available' : 'Available to bid'}</Text>
              <Text style={styles.heroAmount} accessibilityLabel={`Available ${formatCurrency(available)}`}>
                {formatCurrency(available)}
              </Text>
              <Text style={styles.body}>{heroNote}</Text>
              <View style={[styles.heroActions, styles.heroActionsTop]}>
                <PrimaryButton label="Add money" onPress={openFund} style={styles.heroButton} />
                <SecondaryButton label="Withdraw" onPress={openWithdraw} style={styles.heroButton} />
              </View>
            </GlassCard>

            <View style={styles.section}>
              <SectionLabel>Transactions</SectionLabel>
            </View>
            <GlassCard style={styles.list}>
              {transactions.length ? (
                transactions.map((t, i) => renderTransaction(t, i === transactions.length - 1))
              ) : !loaded ? (
                <SkeletonGroup>
                  <TxSkeletonRow />
                  <TxSkeletonRow />
                </SkeletonGroup>
              ) : walletError ? (
                <View style={styles.empty}>
                  <Text style={styles.rowTitle}>We couldn't load your transactions</Text>
                  <TextButton label="Try again" onPress={() => fetchTransactions()} />
                </View>
              ) : (
                <View style={styles.empty}>
                  <Text style={styles.rowTitle}>No transactions yet</Text>
                  <Text style={styles.caption}>Money you add, bid holds, refunds and withdrawals show here.</Text>
                </View>
              )}
            </GlassCard>
            {pagination.hasMore ? (
              <TextButton label={isLoading ? 'Loading…' : 'Show more'} onPress={loadMoreTransactions} />
            ) : null}
          </>
        )}
      </ScrollView>

      {/* Add money */}
      <BottomSheet
        visible={fundOpen}
        onClose={() => setFundOpen(false)}
        onClosed={() => {
          if (!checkoutReadyRef.current) return;
          checkoutReadyRef.current = false;
          setShowPaymentWebView(true);
        }}
      >
        <Text style={styles.sheetTitle}>Add money</Text>
        <Text style={styles.sheetSub}>Pay by card or bank transfer on Paystack. Your wallet updates once it's paid.</Text>

        <Text style={styles.label}>Amount</Text>
        <AmountField
          value={fundAmount}
          error={!!fundError}
          label="Amount to add"
          onChange={t => {
            setFundAmount(t);
            if (fundError) setFundError(null);
          }}
          onBlur={() => setFundError(fundAmount ? fundCheck(fundAmount) : null)}
        />
        {fundError ? <Text style={styles.errorText}>{fundError}</Text> : null}
        <View style={styles.quick}>
          {QUICK_AMOUNTS.map(a => {
            const on = fundAmount === String(a);
            return (
              <Pressable
                key={a}
                onPress={() => {
                  setFundAmount(String(a));
                  setFundError(null);
                }}
                hitSlop={4}
                style={({ pressed }) => [styles.preset, on && styles.presetOn, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
              >
                <Text style={[styles.presetText, on && styles.presetTextOn]}>{formatCurrency(a)}</Text>
              </Pressable>
            );
          })}
        </View>

        {!userEmail ? (
          <SheetNote tone="amber" style={styles.noteGap}>
            Add an email to your account first. Paystack sends your receipt there.
          </SheetNote>
        ) : null}

        <PrimaryButton
          label={funding ? 'Opening Paystack…' : 'Continue to Paystack'}
          onPress={handleFund}
          disabled={funding || !userEmail}
          style={styles.sheetAction}
        />
      </BottomSheet>

      {/* Withdraw */}
      <BottomSheet visible={withdrawOpen} onClose={() => setWithdrawOpen(false)}>
        <Text style={styles.sheetTitle}>Withdraw</Text>
        {!paysOut ? (
          <>
            <Text style={styles.sheetSub}>This account can't withdraw from the app. Contact support to withdraw.</Text>
            <SecondaryButton
              label="Close"
              onPress={() => setWithdrawOpen(false)}
              style={[styles.secondaryOutline, styles.sheetAction]}
            />
          </>
        ) : !payout ? (
          payoutLoadError ? (
            <>
              <Text style={[styles.errorText, styles.sheetLead]}>{payoutLoadError}</Text>
              <SecondaryButton
                label="Try again"
                onPress={loadPayout}
                style={[styles.secondaryOutline, styles.sheetAction]}
              />
            </>
          ) : (
            <ActivityIndicator color={G.blue} style={styles.loader} />
          )
        ) : !payout.account || !payout.two_step_enabled ? (
          <>
            <Text style={styles.sheetSub}>{isSeller ? 'Before your first payout:' : 'Before you withdraw:'}</Text>
            <GateRow
              icon="business-outline"
              title={isSeller ? 'Add your payout account' : 'Add your bank account'}
              sub={isSeller ? 'Must be in your registered business name.' : 'Must be in your name.'}
              done={!!payout.account}
            />
            <GateRow
              icon="shield-checkmark-outline"
              title="Turn on 2-step sign-in"
              sub="Keeps your money safe if someone gets your password."
              done={payout.two_step_enabled}
            />
            {!payout.account ? (
              <PrimaryButton
                label={isSeller ? 'Add payout account' : 'Add bank account'}
                onPress={() => goFix(accountRoute)}
                style={styles.sheetAction}
              />
            ) : null}
            {!payout.two_step_enabled ? (
              payout.account ? (
                <PrimaryButton label="Turn on 2-step sign-in" onPress={() => goFix(twoStepRoute)} style={styles.sheetAction} />
              ) : (
                <SecondaryButton
                  label="Turn on 2-step sign-in"
                  onPress={() => goFix(twoStepRoute)}
                  style={[styles.secondaryOutline, styles.buttonGap]}
                />
              )
            ) : null}
          </>
        ) : (
          (() => {
            const closed = isBuyer && !!buyerWithdraw && !buyerWithdraw.open;
            const paused = isBuyer && !!buyerWithdraw?.pausedUntil;
            const n = parseInt(withdrawAmount, 10);
            return (
              <>
                <Text style={styles.sheetSub}>{formatCurrency(available)} available</Text>

                <Text style={styles.label}>Paid to</Text>
                <View style={styles.accountRow}>
                  <View style={[styles.bankTile, { backgroundColor: TINT.green.bg }]}>
                    <Ionicons name="business-outline" size={20} color={TINT.green.text} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {payout.account.account_name}
                    </Text>
                    <Text
                      style={styles.caption}
                      accessibilityLabel={`${payout.account.bank_name}, account ending ${payout.account.account_number_last4}`}
                    >
                      {payout.account.bank_name} ••••{payout.account.account_number_last4}
                    </Text>
                  </View>
                  <Pressable onPress={() => goFix(accountRoute)} hitSlop={12} accessibilityRole="button">
                    <Text style={styles.link}>Change</Text>
                  </Pressable>
                </View>

                <Text style={styles.label}>Amount</Text>
                <AmountField
                  value={withdrawAmount}
                  error={!!withdrawError}
                  label="Amount to withdraw"
                  onChange={t => {
                    setWithdrawAmount(t);
                    if (withdrawError) setWithdrawError(null);
                  }}
                  onBlur={() => setWithdrawError(withdrawAmount ? withdrawCheck(withdrawAmount) : null)}
                />
                {withdrawError ? <Text style={styles.errorText}>{withdrawError}</Text> : null}

                <SheetNote tone={closed || paused ? 'amber' : 'neutral'} style={styles.noteGap}>
                  {closed
                    ? "Withdrawals aren't open yet. Your money stays safe in your wallet."
                    : paused && buyerWithdraw?.pausedUntil
                      ? `Withdrawals resume ${when(buyerWithdraw.pausedUntil)}: your bank account changed recently.`
                      : isSeller
                        ? `Payouts only go to your payout account. Minimum ${formatCurrency(withdrawMin)}.`
                        : `Withdrawals only go to your bank account in your name. Minimum ${formatCurrency(withdrawMin)}.`}
                </SheetNote>

                <PrimaryButton
                  label={sending ? 'Sending…' : n > 0 ? `Send ${formatCurrency(n)} to my bank` : 'Send to my bank'}
                  onPress={handleWithdraw}
                  disabled={sending || closed || paused}
                  style={styles.sheetAction}
                />
              </>
            );
          })()
        )}
      </BottomSheet>

      {/* Paystack */}
      <Modal
        visible={showPaymentWebView}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={closePaymentWebView}
      >
        {/* A Modal is its own native root: give it safe-area insets so the header clears the status bar. */}
        <SafeAreaProvider>
          <GlassScreen edges={['top', 'bottom']}>
            <GlassHeader title="Add money" onBack={closePaymentWebView} />
            <View style={styles.webWrap}>
              {paymentUrl ? (
                <WebView
                  source={{ uri: paymentUrl }}
                  style={styles.web}
                  onShouldStartLoadWithRequest={handleShouldStartLoad}
                  onLoadStart={() => setIsPaymentLoading(true)}
                  onLoadEnd={() => setIsPaymentLoading(false)}
                  startInLoadingState
                  renderLoading={() => (
                    <View style={styles.webLoading}>
                      <ActivityIndicator color={G.blue} />
                    </View>
                  )}
                  javaScriptEnabled
                  domStorageEnabled
                  thirdPartyCookiesEnabled
                  sharedCookiesEnabled
                />
              ) : (
                <View style={styles.webLoading}>
                  <ActivityIndicator color={G.blue} />
                </View>
              )}
              {isPaymentLoading ? (
                <View style={[styles.webLoading, styles.webOverlay]} pointerEvents="none">
                  <ActivityIndicator color={G.blue} />
                </View>
              ) : null}
            </View>
          </GlassScreen>
        </SafeAreaProvider>
      </Modal>
    </GlassScreen>
  );
};

/** ₦ + whole naira with commas, 52px input (design guide › Inputs). */
const AmountField: React.FC<{
  value: string;
  error: boolean;
  label: string;
  onChange: (t: string) => void;
  onBlur: () => void;
}> = ({ value, error, label, onChange, onBlur }) => {
  const [focused, setFocused] = useState(false);
  return (
    <View style={[styles.input, focused && styles.inputFocused, error && styles.inputError]}>
      <Text style={styles.naira}>₦</Text>
      <TextInput
        // Shown with commas (design guide › Money); the state keeps digits only.
        value={value ? Number(value).toLocaleString('en-NG') : ''}
        onChangeText={t => onChange(digitsOnly(t))}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          onBlur();
        }}
        keyboardType="number-pad"
        placeholder="0"
        placeholderTextColor={G.faint}
        style={styles.amountText}
        accessibilityLabel={label}
      />
    </View>
  );
};

/** One thing needed before a withdrawal; done ones show a green "Done" (the buttons below fix the rest). */
const GateRow: React.FC<{
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  sub: string;
  done: boolean;
}> = ({ icon, title, sub, done }) => (
  <View style={styles.gateRow} accessible accessibilityLabel={`${title}. ${done ? 'Done' : sub}`}>
    <View style={[styles.bankTile, done && { backgroundColor: TINT.green.bg }]}>
      <Ionicons name={done ? 'checkmark' : icon} size={20} color={done ? TINT.green.text : G.slate} />
    </View>
    <View style={styles.flex}>
      <Text style={styles.rowTitle}>{title}</Text>
      <Text style={styles.caption}>{sub}</Text>
    </View>
    {done ? (
      <View style={[styles.chip, styles.chipInline, { backgroundColor: TINT.green.bg }]}>
        <Text style={[styles.chipText, { color: TINT.green.text }]}>Done</Text>
      </View>
    ) : null}
  </View>
);

/** Note on a white sheet: neutral Fill for info, amber tint for a heads-up (design guide › Feedback). */
const SheetNote: React.FC<{ tone: 'neutral' | 'amber'; children: string; style?: StyleProp<ViewStyle> }> = ({
  tone,
  children,
  style,
}) => (
  <View style={[styles.note, { backgroundColor: tone === 'amber' ? TINT.amber.bg : TINT.fill }, style]}>
    <Text style={[styles.noteText, { color: tone === 'amber' ? TINT.amber.text : G.slate }]}>{children}</Text>
  </View>
);

const TxSkeletonRow: React.FC = () => (
  <View style={styles.row}>
    <Bone w={40} h={40} r={12} tone="card" />
    <View style={[styles.flex, styles.boneLines]}>
      <Bone w="50%" h={14} r={7} tone="card" />
      <Bone w="35%" h={12} r={6} tone="card" />
    </View>
    <Bone w={64} h={14} r={7} tone="card" />
  </View>
);

const WalletSkeleton: React.FC = () => (
  <SkeletonGroup>
    <GlassCard style={styles.hero}>
      <Bone w={110} h={13} r={6} tone="card" />
      <Bone w={180} h={32} r={10} tone="card" style={styles.boneGap} />
      <Bone w="85%" h={14} r={7} tone="card" style={styles.boneGap} />
      <View style={[styles.heroActions, styles.heroActionsTop]}>
        <Bone w="48%" h={50} r={14} tone="card" />
        <Bone w="48%" h={50} r={14} tone="card" />
      </View>
    </GlassCard>
    <View style={styles.section}>
      <Bone w={110} h={12} r={6} />
    </View>
    <GlassCard style={styles.list}>
      <TxSkeletonRow />
      <TxSkeletonRow />
    </GlassCard>
  </SkeletonGroup>
);

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.75 },
  content: { paddingHorizontal: 20, paddingTop: 4, paddingBottom: 40 },
  loader: { marginVertical: 32 },

  hero: { padding: 20 },
  heroLabel: { color: G.slate, fontSize: 13, fontFamily: fonts.regular },
  heroAmount: {
    color: G.ink,
    fontSize: 32,
    lineHeight: 40,
    letterSpacing: -0.64,
    fontFamily: fonts.medium,
    fontVariant: ['tabular-nums'],
    marginTop: 4,
  },
  body: { color: G.slate, fontSize: 14, lineHeight: 20, fontFamily: fonts.regular, marginTop: 8 },
  heroActions: { flexDirection: 'row', gap: 12 },
  heroActionsTop: { marginTop: 16 },
  // Same padding on both so `flex: 1` gives two equal halves.
  heroButton: { flex: 1, paddingHorizontal: 16 },

  section: { marginTop: 32 },
  list: { overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14 },
  rowLine: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(28,31,42,0.08)' },
  txTile: { width: 40, height: 40, borderRadius: 12, backgroundColor: TINT.fill, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { color: G.ink, fontSize: 15, fontFamily: fonts.medium },
  caption: { color: G.muted, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, marginTop: 2 },
  rowRight: { alignItems: 'flex-end' },
  amount: { color: G.ink, fontSize: 15, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },
  chip: { alignSelf: 'flex-end', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, marginTop: 6 },
  chipInline: { marginTop: 0, alignSelf: 'center' },
  chipText: { fontSize: 12, fontFamily: fonts.medium },
  empty: { paddingHorizontal: 16, paddingVertical: 16 },

  sheetTitle: { color: G.ink, fontSize: 19, letterSpacing: -0.19, fontFamily: fonts.medium },
  sheetSub: { color: G.slate, fontSize: 14, lineHeight: 20, fontFamily: fonts.regular, marginTop: 4 },
  sheetLead: { marginTop: 12 },
  sheetAction: { marginTop: 20 },
  buttonGap: { marginTop: 12 },
  secondaryOutline: { borderWidth: 1, borderColor: '#EDEFF4' },
  label: { color: G.slate, fontSize: 14, fontFamily: fonts.medium, marginTop: 20, marginBottom: 8 },
  link: { color: G.blue600, fontSize: 14, fontFamily: fonts.medium },

  input: {
    height: 52,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#EDEFF4',
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  inputFocused: { borderColor: G.blue },
  inputError: { borderColor: G.red },
  naira: { color: G.slate, fontSize: 19, fontFamily: fonts.medium },
  amountText: {
    flex: 1,
    height: '100%',
    color: G.ink,
    fontSize: 19,
    fontFamily: fonts.medium,
    fontVariant: ['tabular-nums'],
  },
  errorText: { color: G.red, fontSize: 13, lineHeight: 19, fontFamily: fonts.regular, marginTop: 8 },
  quick: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  // Amount presets: quiet Fill chips; the picked one is Blue 50 with Blue 600 text.
  preset: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 9,
    backgroundColor: TINT.fill,
    borderWidth: 1,
    borderColor: TINT.fill,
    justifyContent: 'center',
  },
  presetOn: { backgroundColor: TINT.blue.bg, borderColor: G.blue },
  presetText: { color: G.ink, fontSize: 14, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },
  presetTextOn: { color: TINT.blue.text },

  note: { paddingHorizontal: 16, paddingVertical: 12, borderRadius: 14 },
  noteText: { fontSize: 14, lineHeight: 20, fontFamily: fonts.regular },
  noteGap: { marginTop: 16 },

  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#EDEFF4',
  },
  gateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#EDEFF4',
    marginTop: 12,
  },
  bankTile: { width: 40, height: 40, borderRadius: 12, backgroundColor: TINT.fill, alignItems: 'center', justifyContent: 'center' },

  webWrap: { flex: 1, marginHorizontal: 20, marginBottom: 12, borderRadius: 18, overflow: 'hidden', backgroundColor: '#FFFFFF' },
  web: { flex: 1, backgroundColor: '#FFFFFF' },
  webLoading: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF' },
  webOverlay: { backgroundColor: G.card },

  boneGap: { marginTop: 10 },
  boneLines: { gap: 6 },
});
