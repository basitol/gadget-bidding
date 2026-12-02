import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  RefreshControl,
  TouchableOpacity,
  TouchableWithoutFeedback,
  Modal,
  TextInput,
  Alert,
  FlatList,
  Linking,
  AppState,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { colors, fonts, spacing, borderRadius } from '../../constants';
import { Ionicons } from '@expo/vector-icons';
import { WebView, WebViewNavigation } from 'react-native-webview';
import { WalletCard, Button, EmptyState, LoadingScreen, BottomSheet } from '../../components';
import { useIsTabRoot } from '../../hooks';
import { useAuthStore, useWalletStore } from '../../store';
import { walletService, payoutService, PayoutError, withdrawalService } from '../../services';
import type { PayoutAccountState } from '../../services';
import {
  formatCurrency,
  formatDateTime,
  formatRelativeTime,
  getTransactionTypeLabel,
  getTransactionStatusLabel,
} from '../../utils';
import { WalletTransaction } from '../../types';
import { useToastStore } from '../../store/toastStore';

export const WalletScreen: React.FC<{ route?: any }> = ({ route }) => {
  const navigation = useNavigation();
  const isTabRoot = useIsTabRoot();
  const [showFundModal, setShowFundModal] = useState(false);
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [paymentUrl, setPaymentUrl] = useState<string | null>(null);
  const [paymentReference, setPaymentReference] = useState<string | null>(null);
  const [showPaymentWebView, setShowPaymentWebView] = useState(false);
  const [isPaymentLoading, setIsPaymentLoading] = useState(false);
  const [pendingDeposit, setPendingDeposit] = useState<string | null>(null);
  const isVerifyingRef = useRef(false);
  const pendingDepositRef = useRef<string | null>(null);
  const verifyRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webViewRef = useRef<WebView>(null);

  const {
    wallet,
    transactions,
    isLoading,
    isRefreshing,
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
  const [payout, setPayout] = useState<PayoutAccountState | null>(null);
  const [payoutLoadError, setPayoutLoadError] = useState<string | null>(null);
  const [buyerWithdraw, setBuyerWithdraw] = useState<{ open: boolean; min: number; pausedUntil: string | null } | null>(null);
  const accountRoute = isSeller ? 'PayoutAccount' : 'WithdrawalAccount';
  const twoStepRoute = isSeller ? 'TwoStepSetup' : 'Security';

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
        error instanceof Error && error.message ? error.message : "We couldn't load your payout account."
      );
    }
  }, [isSeller]);

  const openWithdraw = () => {
    setShowWithdrawModal(true);
    if (paysOut) loadPayout();
  };

  // Back from adding the account or turning on 2-step: show the up-to-date state.
  useFocusEffect(
    useCallback(() => {
      if (paysOut) loadPayout();
    }, [paysOut, loadPayout])
  );

  const goFix = (route: string) => {
    setShowWithdrawModal(false);
    (navigation as any).navigate(route);
  };

  useEffect(() => {
    loadData();
  }, []);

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
          setPendingDeposit(null);
          clearVerifyRetry();
          await refreshWallet();
          useToastStore.getState().show('Your wallet has been credited.', 'success');
        }
      } catch (error) {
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
      setPendingDeposit(reference);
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

  useEffect(() => {
    const ref = (route?.params as any)?.reference;
    if (ref) {
      startVerification(ref);
    }
  }, [route?.params, startVerification]);

  useEffect(() => {
    return () => clearVerifyRetry();
  }, [clearVerifyRetry]);

  const loadData = async () => {
    await Promise.all([fetchWallet(), fetchTransactions()]);
  };

  const closePaymentWebView = () => {
    setShowPaymentWebView(false);
    setPaymentUrl(null);
    setPaymentReference(null);
    setIsPaymentLoading(false);
  };

  const handleShouldStartLoad = (request: any): boolean => {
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
        const parsedUrl = new URL(url);
        const reference = parsedUrl.searchParams.get('reference');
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

  const handleWebViewLoadStart = () => {
    setIsPaymentLoading(true);
  };

  const handleWebViewLoadEnd = () => {
    setIsPaymentLoading(false);
  };

  const handleFund = async () => {
    const amount = parseInt(fundAmount, 10);
    if (isNaN(amount) || amount < 100) {
      useToastStore.getState().show('Minimum deposit is ₦100', 'error');
      return;
    }

    setIsProcessing(true);
    try {
      if (!userEmail) {
        useToastStore.getState().show(
          'Please add an email to your account before funding your wallet.',
          'error'
        );
        return;
      }

      const response = await walletService.initiateDeposit({
        amount,
        payment_method: 'paystack',
        email: userEmail,
      });

      setShowFundModal(false);
      setFundAmount('');

      if (response.data.authorization_url) {
        pendingDepositRef.current = response.data.reference;
        setPendingDeposit(response.data.reference);
        clearVerifyRetry();
        setPaymentReference(response.data.reference);
        setPaymentUrl(response.data.authorization_url);
        setShowPaymentWebView(true);
      }
    } catch (error) {
      useToastStore.getState().show('Failed to initiate deposit. Please try again.', 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleWithdraw = async () => {
    const amount = parseInt(withdrawAmount, 10);
    const availableBalance =
      (wallet?.balance || 0) - (wallet?.held_balance || 0);

    if (isNaN(amount) || amount < 1000) {
      useToastStore.getState().show('Minimum withdrawal is ₦1,000', 'error');
      return;
    }

    if (amount > availableBalance) {
      useToastStore.getState().show(`You can only withdraw up to ${formatCurrency(availableBalance)}`, 'error');
      return;
    }

    if (paysOut) {
      setIsProcessing(true);
      try {
        const { payout: sent, message } = await payoutService.withdraw(amount);
        setShowWithdrawModal(false);
        setWithdrawAmount('');
        useToastStore.getState().show(
          message ||
            `On its way to ${sent.payout_account.bank_name} ••••${sent.payout_account.account_number_last4}.`,
          'success'
        );
        await refreshWallet();
      } catch (error) {
        const code = error instanceof PayoutError ? error.code : undefined;
        if (code === 'PAYOUT_ACCOUNT_REQUIRED' || code === 'WITHDRAWAL_ACCOUNT_REQUIRED' || code === 'TWO_STEP_REQUIRED') {
          await loadPayout(); // the sheet now shows what's missing
        } else {
          useToastStore.getState().show(
            error instanceof Error && error.message ? error.message : "We couldn't send your payout. Try again.",
            'error'
          );
          if (code === 'PAYOUT_NOT_SENT') refreshWallet();
        }
      } finally {
        setIsProcessing(false);
      }
      return;
    }

    // For now, show a message about withdrawal
    useToastStore.getState().show(
      'Withdrawals require bank account verification. Contact support to complete a withdrawal.',
      'info',
      { duration: 6000 }
    );
    setShowWithdrawModal(false);
  };

  const getTransactionIcon = (type: string): keyof typeof Ionicons.glyphMap => {
    const icons: Record<string, keyof typeof Ionicons.glyphMap> = {
      deposit: 'wallet-outline',
      withdrawal: 'cash-outline',
      bid_hold: 'lock-closed-outline',
      bid_release: 'lock-open-outline',
      bid_charge: 'trophy-outline',
      sale_credit: 'card-outline',
      refund: 'return-up-back-outline',
    };
    return icons[type] || 'card-outline';
  };

  const getTransactionColor = (type: string): string => {
    if (['deposit', 'sale_credit', 'bid_release', 'refund'].includes(type)) {
      return colors.success;
    }
    return colors.error;
  };

  const renderTransaction = ({ item }: { item: WalletTransaction }) => {
    // const transactionType = item.type || 'transaction';
    const transactionType = item.transaction_type || item.type || 'deposit';
    const transactionStatus = item.status || 'pending';

    return (
      <TouchableOpacity style={styles.transactionItem} activeOpacity={0.7}>
        <View style={styles.transactionLeft}>
          <View style={styles.transactionIcon}>
            <Ionicons
              name={getTransactionIcon(transactionType)}
              size={20}
              color={colors.text}
            />
          </View>
          <View>
            <Text style={styles.transactionType}>
              {getTransactionTypeLabel(transactionType)}
            </Text>
            <Text style={styles.transactionTime}>
              {formatRelativeTime(item.created_at)}
            </Text>
          </View>
        </View>
        <View style={styles.transactionRight}>
          <Text
            style={[
              styles.transactionAmount,
              { color: getTransactionColor(transactionType) },
            ]}
          >
            {[
              'deposit',
              'sale',
              'sale_credit',
              'bid_release',
              'refund',
            ].includes(transactionType)
              ? '+'
              : '-'}
            {formatCurrency(item.amount)}
          </Text>
          <Text style={styles.transactionStatus}>
            {getTransactionStatusLabel(transactionStatus)}
          </Text>
        </View>
      </TouchableOpacity>
    );
  };

  if (isLoading && !wallet) {
    return <LoadingScreen message="Loading wallet..." />;
  }

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={refreshWallet}
            tintColor={colors.primary}
          />
        }
      >
        {/* Header */}
        <View style={styles.header}>
          {!isTabRoot && navigation.canGoBack() ? (
            <TouchableOpacity
              onPress={() => navigation.goBack()}
              style={styles.backButton}
            >
              <Ionicons name="chevron-back" size={20} color={colors.text} />
            </TouchableOpacity>
          ) : null}
          <Text style={styles.title}>Wallet</Text>
        </View>

        {/* Wallet Card */}
        <View style={styles.walletCardContainer}>
          <WalletCard
            balance={wallet?.balance || 0}
            heldBalance={wallet?.held_balance || 0}
            onFund={() => setShowFundModal(true)}
            onWithdraw={openWithdraw}
          />
        </View>

        {/* Quick Stats */}
        <View style={styles.statsContainer}>
          <View style={styles.statItem}>
            <Text style={styles.statValue}>
              {formatCurrency(
                (wallet?.balance || 0) - (wallet?.held_balance || 0)
              )}
            </Text>
            <Text style={styles.statLabel}>Available</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>
              {formatCurrency(wallet?.held_balance || 0)}
            </Text>
            <Text style={styles.statLabel}>In Bids</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{transactions.length}</Text>
            <Text style={styles.statLabel}>Transactions</Text>
          </View>
        </View>

        {/* Transactions */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Recent Transactions</Text>
          </View>

          {transactions.length === 0 ? (
            <EmptyState
              icon="card-outline"
              title="No Transactions"
              message="Your transaction history will appear here once you fund your wallet or place bids."
              actionLabel="Fund Wallet"
              onAction={() => setShowFundModal(true)}
            />
          ) : (
            <FlatList
              data={transactions}
              keyExtractor={item => item.id}
              renderItem={renderTransaction}
              scrollEnabled={false}
              onEndReached={loadMoreTransactions}
              onEndReachedThreshold={0.5}
            />
          )}
        </View>

        <View style={styles.bottomPadding} />
      </ScrollView>

      {/* Fund sheet */}
      <BottomSheet
        visible={showFundModal}
        onClose={() => setShowFundModal(false)}
        style={styles.modalContent}
      >
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Fund Wallet</Text>
              <TouchableOpacity onPress={() => setShowFundModal(false)}>
                <Ionicons
                  name="close"
                  size={22}
                  color={colors.textSecondary}
                />
              </TouchableOpacity>
            </View>

            <View style={styles.modalBody}>
              <Text style={styles.modalLabel}>Amount (₦)</Text>
              <TextInput
                style={styles.amountInput}
                value={fundAmount}
                onChangeText={setFundAmount}
                keyboardType="number-pad"
                placeholder="Enter amount"
                placeholderTextColor={colors.textMuted}
              />

              <View style={styles.quickAmounts}>
                {[1000, 5000, 10000, 20000, 50000].map(amount => (
                  <TouchableOpacity
                    key={amount}
                    style={styles.quickAmountButton}
                    onPress={() => setFundAmount(amount.toString())}
                  >
                    <Text style={styles.quickAmountText}>
                      {formatCurrency(amount)}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              <View style={styles.paymentMethods}>
                <Text style={styles.paymentLabel}>Payment Method</Text>
                <View style={styles.paymentOption}>
                  <Ionicons
                    name="card-outline"
                    size={22}
                    color={colors.primary}
                    style={styles.paymentIcon}
                  />
                  <Text style={styles.paymentName}>Paystack (Card/Bank)</Text>
                  <View style={styles.paymentSelected} />
                </View>
              </View>

              <Button
                title="Continue to Payment"
                onPress={handleFund}
                loading={isProcessing}
                fullWidth
                size="lg"
              />
            </View>
      </BottomSheet>

      {/* Withdraw sheet */}
      <BottomSheet
        visible={showWithdrawModal}
        onClose={() => setShowWithdrawModal(false)}
        style={styles.modalContent}
      >
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Withdraw Funds</Text>
            <TouchableOpacity onPress={() => setShowWithdrawModal(false)}>
              <Ionicons
                name="close"
                size={22}
                color={colors.textSecondary}
              />
            </TouchableOpacity>
          </View>

          {paysOut ? (
            <View style={styles.modalBody}>
              {!payout ? (
                payoutLoadError ? (
                  <>
                    <Text style={styles.payoutError}>{payoutLoadError}</Text>
                    <Button title="Try again" onPress={loadPayout} variant="outline" fullWidth size="lg" />
                  </>
                ) : (
                  <ActivityIndicator color={colors.primary} style={styles.payoutLoader} />
                )
              ) : !payout.account || !payout.two_step_enabled ? (
                <>
                  <Text style={styles.payoutLead}>{isSeller ? 'Before your first payout' : 'Before you withdraw'}</Text>
                  {!payout.account ? (
                    <View style={styles.payoutStep}>
                      <Ionicons name="business-outline" size={20} color={colors.text} />
                      <View style={styles.payoutStepText}>
                        <Text style={styles.payoutStepTitle}>{isSeller ? 'Add your payout account' : 'Add your bank account'}</Text>
                        <Text style={styles.payoutStepSub}>
                          {isSeller ? 'Must be in your registered business name.' : 'Must be in your name.'}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                  {!payout.two_step_enabled ? (
                    <View style={styles.payoutStep}>
                      <Ionicons name="shield-checkmark-outline" size={20} color={colors.text} />
                      <View style={styles.payoutStepText}>
                        <Text style={styles.payoutStepTitle}>Turn on 2-step sign-in</Text>
                        <Text style={styles.payoutStepSub}>
                          {isSeller ? 'Required before your first payout.' : 'Required before you withdraw.'}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                  {!payout.account ? (
                    <Button
                      title={isSeller ? 'Add payout account' : 'Add bank account'}
                      onPress={() => goFix(accountRoute)}
                      fullWidth
                      size="lg"
                    />
                  ) : null}
                  {!payout.two_step_enabled ? (
                    <Button
                      title="Turn on 2-step sign-in"
                      onPress={() => goFix(twoStepRoute)}
                      variant={payout.account ? 'primary' : 'outline'}
                      fullWidth
                      size="lg"
                      style={!payout.account ? styles.payoutSecondButton : undefined}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <View style={styles.availableBalance}>
                    <Text style={styles.availableLabel}>Available Balance</Text>
                    <Text style={styles.availableAmount}>
                      {formatCurrency((wallet?.balance || 0) - (wallet?.held_balance || 0))}
                    </Text>
                  </View>

                  <Text style={styles.modalLabel}>Paid to</Text>
                  <View style={styles.payoutTo}>
                    <View style={styles.payoutStepText}>
                      <Text style={styles.payoutStepTitle}>
                        {payout.account.bank_name} ••••{payout.account.account_number_last4}
                      </Text>
                      <Text style={styles.payoutStepSub}>{payout.account.account_name}</Text>
                    </View>
                    <TouchableOpacity onPress={() => goFix(accountRoute)} hitSlop={8} accessibilityRole="button">
                      <Text style={styles.payoutChange}>Change</Text>
                    </TouchableOpacity>
                  </View>

                  <Text style={styles.modalLabel}>Amount (₦)</Text>
                  <TextInput
                    style={styles.amountInput}
                    value={withdrawAmount}
                    onChangeText={t => setWithdrawAmount(t.replace(/\D/g, ''))}
                    keyboardType="number-pad"
                    placeholder="Enter amount"
                    placeholderTextColor={colors.textMuted}
                    accessibilityLabel="Amount to withdraw"
                  />

                  <View style={styles.withdrawInfo}>
                    <Ionicons name="information-circle-outline" size={20} color={colors.primary} />
                    <Text style={styles.withdrawInfoText}>
                      {isSeller
                        ? 'Payouts only go to your payout account. Minimum withdrawal is ₦1,000.'
                        : buyerWithdraw && !buyerWithdraw.open
                          ? "Withdrawals aren't open yet. Your money stays safe in your wallet."
                          : buyerWithdraw?.pausedUntil
                            ? `Withdrawals resume on ${formatDateTime(buyerWithdraw.pausedUntil)}: your bank account changed recently.`
                            : `Withdrawals only go to your bank account in your name. Minimum ₦${(buyerWithdraw?.min ?? 1000).toLocaleString()}.`}
                    </Text>
                  </View>

                  <Button
                    title={
                      parseInt(withdrawAmount, 10) > 0
                        ? `Send ${formatCurrency(parseInt(withdrawAmount, 10))} to my bank`
                        : 'Send to my bank'
                    }
                    onPress={handleWithdraw}
                    loading={isProcessing}
                    disabled={isBuyer && (!buyerWithdraw?.open || !!buyerWithdraw?.pausedUntil)}
                    fullWidth
                    size="lg"
                  />
                </>
              )}
            </View>
          ) : (
          <View style={styles.modalBody}>
            <View style={styles.availableBalance}>
              <Text style={styles.availableLabel}>Available Balance</Text>
              <Text style={styles.availableAmount}>
                {formatCurrency(
                  (wallet?.balance || 0) - (wallet?.held_balance || 0)
                )}
              </Text>
            </View>

            <Text style={styles.modalLabel}>Amount (₦)</Text>
            <TextInput
              style={styles.amountInput}
              value={withdrawAmount}
              onChangeText={setWithdrawAmount}
              keyboardType="number-pad"
              placeholder="Enter amount"
              placeholderTextColor={colors.textMuted}
            />

            <View style={styles.withdrawInfo}>
              <Ionicons
                name="information-circle-outline"
                size={20}
                color={colors.primary}
              />
              <Text style={styles.withdrawInfoText}>
                Withdrawals are processed within 24 hours. Minimum
                withdrawal is ₦1,000.
              </Text>
            </View>

            <Button
              title="Request Withdrawal"
              onPress={handleWithdraw}
              loading={isProcessing}
              fullWidth
              size="lg"
            />
          </View>
          )}
      </BottomSheet>

      <Modal
        visible={showPaymentWebView}
        animationType="slide"
        onRequestClose={closePaymentWebView}
      >
        <SafeAreaView style={styles.webViewContainer} edges={['top', 'left', 'right']}>
          <View style={styles.paymentHeader}>
            <TouchableOpacity onPress={closePaymentWebView} style={styles.backButton}>
              <Ionicons name="chevron-back" size={20} color={colors.text} />
            </TouchableOpacity>
            <Text style={styles.paymentTitle}>Paystack Checkout</Text>
            <View style={styles.placeholder} />
          </View>
          {paymentUrl ? (
            <WebView
              ref={webViewRef}
              source={{ uri: paymentUrl }}
              style={styles.webView}
              onShouldStartLoadWithRequest={handleShouldStartLoad}
              onLoadStart={handleWebViewLoadStart}
              onLoadEnd={handleWebViewLoadEnd}
              startInLoadingState
              javaScriptEnabled
              domStorageEnabled
            />
          ) : (
            <View style={styles.webViewLoading}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={styles.loadingText}>Preparing payment...</Text>
            </View>
          )}
          {isPaymentLoading && (
            <View style={styles.paymentLoadingOverlay}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          )}
        </SafeAreaView>
      </Modal>

      <Modal
        visible={showPaymentWebView}
        animationType="slide"
        onRequestClose={closePaymentWebView}
      >
        <SafeAreaView style={styles.webViewContainer} edges={['top', 'left', 'right']}>
          <View style={styles.paymentHeader}>
            <TouchableOpacity
              onPress={closePaymentWebView}
              style={styles.backButton}
            >
              <Ionicons name="chevron-back" size={20} color={colors.text} />
            </TouchableOpacity>
            <Text style={styles.paymentTitle}>Paystack Checkout</Text>
            <View style={styles.placeholder} />
          </View>

          {paymentUrl ? (
            <WebView
              ref={webViewRef}
              source={{ uri: paymentUrl }}
              style={styles.webView}
              onShouldStartLoadWithRequest={handleShouldStartLoad}
              onLoadStart={handleWebViewLoadStart}
              onLoadEnd={handleWebViewLoadEnd}
              startInLoadingState
              renderLoading={() => (
                <View style={styles.webViewLoading}>
                  <ActivityIndicator size="large" color={colors.primary} />
                  <Text style={styles.loadingText}>Loading payment page...</Text>
                </View>
              )}
              javaScriptEnabled
              domStorageEnabled
              thirdPartyCookiesEnabled
              sharedCookiesEnabled
            />
          ) : (
            <View style={styles.webViewLoading}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={styles.loadingText}>Preparing payment...</Text>
            </View>
          )}

          {isPaymentLoading && (
            <View style={styles.paymentLoadingOverlay}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          )}
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
  },
  backButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.sm,
  },
  title: {
    fontSize: fonts.sizes.xxxl,
    fontWeight: '700',
    color: colors.text,
  },
  walletCardContainer: {
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.lg,
  },
  statsContainer: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    marginHorizontal: spacing.lg,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    marginBottom: spacing.xl,
  },
  statItem: {
    flex: 1,
    alignItems: 'center',
  },
  statValue: {
    color: colors.text,
    fontSize: fonts.sizes.lg,
    fontWeight: '700',
  },
  statLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizes.xs,
    marginTop: spacing.xs,
  },
  statDivider: {
    width: 1,
    backgroundColor: colors.border,
    marginHorizontal: spacing.md,
  },
  section: {
    paddingHorizontal: spacing.lg,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  sectionTitle: {
    fontSize: fonts.sizes.xl,
    fontWeight: '700',
    color: colors.text,
  },
  transactionItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: colors.surface,
    padding: spacing.md,
    borderRadius: borderRadius.lg,
    marginBottom: spacing.sm,
  },
  transactionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  transactionIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.surfaceLight,
    justifyContent: 'center',
    alignItems: 'center',
  },
  transactionType: {
    color: colors.text,
    fontSize: fonts.sizes.md,
    fontWeight: '500',
  },
  transactionTime: {
    color: colors.textMuted,
    fontSize: fonts.sizes.xs,
    marginTop: 2,
  },
  transactionRight: {
    alignItems: 'flex-end',
  },
  transactionAmount: {
    fontSize: fonts.sizes.md,
    fontWeight: '700',
  },
  transactionStatus: {
    color: colors.textMuted,
    fontSize: fonts.sizes.xs,
    marginTop: 2,
    textTransform: 'capitalize',
  },
  bottomPadding: {
    height: 100,
  },
  modalOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  modalBackground: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.7)',
  },
  modalContent: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: borderRadius.xxl,
    borderTopRightRadius: borderRadius.xxl,
    paddingBottom: spacing.xxl,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: spacing.lg,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  modalTitle: {
    color: colors.text,
    fontSize: fonts.sizes.xl,
    fontWeight: '700',
  },
  modalWrapper: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  webViewContainer: {
    flex: 1,
    backgroundColor: colors.background,
  },
  paymentHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  paymentTitle: {
    color: colors.text,
    fontSize: fonts.sizes.lg,
    fontWeight: '700',
  },
  webView: {
    flex: 1,
  },
  webViewLoading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.lg,
  },
  paymentLoadingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.15)',
  },
  placeholder: {
    width: 40,
  },
  loadingText: {
    marginTop: spacing.sm,
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
  },
  modalBody: {
    padding: spacing.lg,
  },
  modalLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
    marginBottom: spacing.sm,
  },
  amountInput: {
    backgroundColor: colors.surfaceLight,
    borderRadius: borderRadius.lg,
    padding: spacing.lg,
    fontSize: fonts.sizes.xxl,
    fontWeight: '700',
    color: colors.text,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  quickAmounts: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginBottom: spacing.lg,
  },
  quickAmountButton: {
    backgroundColor: colors.surfaceLight,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.md,
  },
  quickAmountText: {
    color: colors.primary,
    fontSize: fonts.sizes.sm,
    fontWeight: '600',
  },
  paymentMethods: {
    marginBottom: spacing.lg,
  },
  paymentLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
    marginBottom: spacing.sm,
  },
  paymentOption: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceLight,
    padding: spacing.md,
    borderRadius: borderRadius.lg,
    borderWidth: 2,
    borderColor: colors.primary,
  },
  paymentIcon: {
    marginRight: spacing.md,
  },
  paymentName: {
    flex: 1,
    color: colors.text,
    fontSize: fonts.sizes.md,
  },
  paymentSelected: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.primary,
  },
  availableBalance: {
    backgroundColor: colors.primary + '20',
    padding: spacing.lg,
    borderRadius: borderRadius.lg,
    marginBottom: spacing.lg,
    alignItems: 'center',
  },
  availableLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
  },
  availableAmount: {
    color: colors.primary,
    fontSize: fonts.sizes.xxl,
    fontWeight: '700',
  },
  withdrawInfo: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: colors.surfaceLight,
    padding: spacing.md,
    borderRadius: borderRadius.md,
    marginBottom: spacing.lg,
    gap: spacing.sm,
  },
  withdrawInfoText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
    lineHeight: 20,
  },
  // Seller payouts: what's missing, and where the money goes.
  payoutLoader: {
    marginVertical: spacing.xxxl,
  },
  payoutError: {
    color: colors.error,
    fontSize: fonts.sizes.md,
    lineHeight: 20,
    marginBottom: spacing.lg,
  },
  payoutLead: {
    color: colors.text,
    fontSize: fonts.sizes.lg,
    fontFamily: fonts.medium,
    marginBottom: spacing.md,
  },
  payoutStep: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surfaceLight,
    padding: spacing.lg,
    borderRadius: borderRadius.lg,
    marginBottom: spacing.md,
  },
  payoutStepText: {
    flex: 1,
  },
  payoutStepTitle: {
    color: colors.text,
    fontSize: fonts.sizes.lg,
    fontFamily: fonts.medium,
  },
  payoutStepSub: {
    color: colors.textSecondary,
    fontSize: fonts.sizes.sm,
    marginTop: spacing.xs,
  },
  payoutSecondButton: {
    marginTop: spacing.md,
  },
  payoutTo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surfaceLight,
    padding: spacing.lg,
    borderRadius: borderRadius.lg,
    marginBottom: spacing.lg,
  },
  payoutChange: {
    color: colors.primary,
    fontSize: fonts.sizes.md,
    fontFamily: fonts.medium,
  },
});
