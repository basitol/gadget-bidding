import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Image, Linking, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { usePreventRemove, type NavigationAction } from '@react-navigation/native';
import { A, AuthButton, AuthShell, AuthTitle, CodeBoxes, authStyles } from '../../components/auth/GlassAuthKit';
import { useConfirmItsYou } from '../../components/auth/ConfirmItsYou';
import { GlassCard } from '../../components/glass';
import { fonts } from '../../constants';
import { authService, meService } from '../../services';
import type { TwoFactorStatus, UserWithTwoFactor } from '../../services/auth.service';
import { useAuthStore } from '../../store';
import { useToastStore } from '../../store/toastStore';
import { TickRow } from './listing/kit';

/**
 * 2-step sign-in for sellers (route 'TwoStepSetup'). Required before the first payout.
 *   Authenticator app (recommended): add the key → enter the code → save the backup codes → done.
 *   Email code: "Confirm it's you" → done (the existing PUT /auth/2fa; no backup codes).
 * Text message is hidden while SMS is on hold (Termii); sellers already on it still sign in with it.
 */

const toast = (m: string, t: 'success' | 'error' = 'error') => useToastStore.getState().show(m, t);
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
// RN core still ships its clipboard module (deprecated, but no extra native dependency or rebuild).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Clipboard: { setString(value: string): void } = require('react-native/Libraries/Components/Clipboard/Clipboard').default;

type Method = 'totp' | 'email';
/** 1 method · 2 key · 3 code · 4 backup codes · 5 done (email goes 1 → 5) */
type Step = 1 | 2 | 3 | 4 | 5;
const CODES: Step = 4;
const DONE: Step = 5;

/** "ABCD EFGH IJKL …": easier to read and type. */
const groupKey = (key: string) => (key.match(/.{1,4}/g) ?? []).join(' ');
/** Screen readers spell a backup code out instead of trying to say it. */
const spell = (code: string) => code.replace(/-/g, '').split('').join(' ');

export const TwoStepSetupScreen: React.FC<{
  navigation: { goBack: () => void; dispatch: (action: NavigationAction) => void };
}> = ({ navigation }) => {
  const setUser = useAuthStore(s => s.setUser);
  const [step, setStep] = useState<Step>(1);
  const [method, setMethod] = useState<Method>('totp');
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const [totp, setTotp] = useState<{ secret: string; otpauth_uri: string } | null>(null);

  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  // The first backup codes: only in memory, shown once on step 4.
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  // Password (plus the current code when 2-step is already on) before a new method is set up.
  const { confirm: confirmItsYou, sheet } = useConfirmItsYou();

  // Leaving before the codes are saved (back button or swipe) loses them: ask first.
  usePreventRemove(step === CODES && !saved, ({ data }) =>
    Alert.alert(
      'Leave without saving your codes?',
      "We won't show them again. If you lose your phone, a backup code is how you sign in.",
      [
        { text: 'Stay', style: 'cancel' },
        { text: 'Leave', style: 'destructive', onPress: () => navigation.dispatch(data.action) },
      ]
    )
  );

  // The user from the confirm call; applied when they leave (Finish, back, or any other way out).
  const confirmed = useRef<UserWithTwoFactor | null>(null);
  useEffect(
    () => () => {
      if (confirmed.current) useAuthStore.getState().setUser(confirmed.current);
    },
    []
  );

  useEffect(() => {
    authService
      .getTwoFactor()
      .then(setStatus)
      .catch(() => setStatus({ enabled: false, method: null, email_hint: null, sms_phone_hint: null }));
  }, []);

  const emailHint = status?.email_hint ?? null;
  // The server needs an email on the account; sellers sign up with one, so this is a backstop.
  const emailAvailable = status === null || !!emailHint;

  const finish = () => {
    if (confirmed.current) {
      setUser(confirmed.current);
      confirmed.current = null;
    }
    navigation.goBack();
  };

  const back = () => {
    // 2-step is on from step 4: back leaves (asking first while the codes aren't saved).
    if (step >= CODES) return finish();
    if (step === 1) return navigation.goBack();
    setCode('');
    setCodeError(null);
    setStep((step - 1) as Step);
  };

  /* ---- Step 1 → 2 (app), or straight to done (email) ---- */
  const chooseMethod = async () => {
    const token = await confirmItsYou('to set up 2-step sign-in');
    if (!token) return;
    setBusy(true);
    try {
      if (method === 'email') {
        const res = await meService.setTwoFactor(true, token);
        const current = useAuthStore.getState().user as UserWithTwoFactor | null;
        if (current) {
          confirmed.current = { ...current, two_factor_enabled: res.two_factor_enabled, two_factor_method: 'email' };
          authService.persistUser(confirmed.current).catch(() => undefined);
        }
        setBackupCodes([]);
        setStep(DONE);
        return;
      }
      setTotp(await authService.setupAuthenticator(token));
      setStep(2);
    } catch (e) {
      toast(errText(e, "We couldn't start that. Try again."));
    } finally {
      setBusy(false);
    }
  };

  /* ---- Step 3 → 4 (backup codes), or 5 on an older server that sends none ---- */
  const confirm = async (value = code) => {
    if (value.length !== 6 || busy) return;
    setBusy(true);
    setCodeError(null);
    try {
      const res = await authService.confirmTwoFactor('totp', value);
      confirmed.current = res.user;
      setBackupCodes(res.backupCodes);
      setSaved(false);
      setStep(res.backupCodes.length ? CODES : DONE);
    } catch (e) {
      setCode('');
      setCodeError(errText(e, "That code didn't match. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const copyKey = () => {
    if (!totp) return;
    Clipboard.setString(totp.secret);
    toast('Key copied', 'success');
  };

  const copyCodes = () => {
    Clipboard.setString(backupCodes.join('\n'));
    toast('Codes copied', 'success');
  };

  const openApp = () => {
    if (!totp) return;
    Linking.openURL(totp.otpauth_uri).catch(() =>
      toast("We couldn't find an authenticator app. Install one, or copy the key into it.")
    );
  };

  const footer =
    step === 1 ? (
      <AuthButton label="Continue" onPress={chooseMethod} busy={busy} disabled={method === 'email' && !emailAvailable} />
    ) : step === 2 ? (
      <AuthButton label="Continue" onPress={() => setStep(3)} />
    ) : step === 3 ? (
      <AuthButton label="Turn on 2-step sign-in" onPress={() => confirm()} disabled={code.length !== 6} busy={busy} />
    ) : step === CODES ? (
      <AuthButton label="Continue" onPress={() => setStep(DONE)} disabled={!saved} />
    ) : (
      <AuthButton label="Finish" onPress={finish} />
    );

  // Email is two steps: choose, then done.
  const progress = method === 'totp' ? { step, of: 5 } : { step: step === DONE ? 2 : 1, of: 2 };

  return (
    <AuthShell title="2-step sign-in" onBack={back} progress={progress} footer={footer}>
      {step === 1 ? (
        <>
          <AuthTitle
            title="Protect your payouts"
            sub="Each time you sign in on a new phone, we'll ask for a code too. Required before your first payout."
          />
          <View style={styles.options} accessibilityRole="radiogroup">
            <MethodCard
              title="Authenticator app"
              sub="Recommended · works without signal"
              selected={method === 'totp'}
              onPress={() => setMethod('totp')}
            />
            <MethodCard
              title="Email code"
              sub={
                !emailAvailable
                  ? 'Add an email to your account first'
                  : `We email a code to ${emailHint ?? 'your business email'} · no extra app`
              }
              selected={method === 'email'}
              disabled={!emailAvailable}
              onPress={() => setMethod('email')}
            />
          </View>
        </>
      ) : null}

      {step === 2 && method === 'totp' && totp ? (
        <>
          <AuthTitle
            title="Add this key to your app"
            sub="In your authenticator app, add an account with a setup key and paste this one. Or open the app from here."
          />
          <View style={styles.card}>
            <Text style={styles.overline}>Setup key</Text>
            <Text style={styles.key} selectable accessibilityLabel={`Setup key ${totp.secret.split('').join(' ')}`}>
              {groupKey(totp.secret)}
            </Text>
            <Pressable
              onPress={copyKey}
              hitSlop={8}
              style={({ pressed }) => [styles.copy, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Copy key"
            >
              <Ionicons name="copy-outline" size={16} color={A.blue600} />
              <Text style={styles.copyText}>Copy key</Text>
            </Pressable>
          </View>
          <Pressable
            onPress={openApp}
            style={({ pressed }) => [styles.secondary, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Ionicons name="open-outline" size={18} color={A.ink} />
            <Text style={styles.secondaryText}>Open authenticator app</Text>
          </Pressable>
          <View style={styles.note}>
            <Text style={styles.noteText}>Keep this key private. Anyone who has it can make your codes.</Text>
          </View>
        </>
      ) : null}

      {step === 3 ? (
        <>
          <AuthTitle
            title="Enter the 6-digit code"
            sub="Type the code your authenticator app shows for Gadgets Bidding. It changes every 30 seconds."
          />
          <CodeBoxes
            value={code}
            onChange={v => {
              setCode(v);
              if (codeError) setCodeError(null);
            }}
            onComplete={confirm}
            error={!!codeError}
          />
          {codeError ? (
            <Text style={authStyles.error} accessibilityRole="alert">
              {codeError}
            </Text>
          ) : null}
        </>
      ) : null}

      {step === CODES ? (
        <>
          <AuthTitle
            title="Save your backup codes"
            sub="If you lose your phone, sign in with one of these instead of a code from the app. Each works once, and we won't show them again."
          />
          <GlassCard style={styles.codesCard}>
            <View style={styles.codes}>
              {backupCodes.map(c => (
                <Text key={c} style={styles.code} selectable accessibilityLabel={spell(c)}>
                  {c}
                </Text>
              ))}
            </View>
            <Pressable
              onPress={copyCodes}
              hitSlop={8}
              style={({ pressed }) => [styles.copy, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Copy all codes"
            >
              <Ionicons name="copy-outline" size={16} color={A.blue600} />
              <Text style={styles.copyText}>Copy all codes</Text>
            </Pressable>
          </GlassCard>
          <View style={styles.note}>
            <Text style={styles.noteText}>Keep them somewhere other than this phone, like a password manager or on paper.</Text>
          </View>
          <GlassCard style={styles.tickCard}>
            <TickRow label="I've saved these somewhere safe" on={saved} onToggle={() => setSaved(v => !v)} last plain />
          </GlassCard>
        </>
      ) : null}

      {step === DONE ? (
        <View style={styles.hero}>
          <View style={styles.heroTile}>
            <Image source={require('../../../assets/icons/shield.png')} style={styles.heroImg} />
          </View>
          <Text style={styles.heroTitle} accessibilityRole="header">
            2-step sign-in is on
          </Text>
          <Text style={styles.heroSub}>
            {method === 'totp'
              ? `When you sign in on a new phone, we'll ask for a code from your authenticator app.${
                  backupCodes.length ? ' No phone? Use one of your backup codes.' : ''
                }`
              : `When you sign in on a new phone, we'll email a code to ${emailHint ?? 'your business email'}. Keep that inbox safe: it's how you get back in.`}
          </Text>
        </View>
      ) : null}
      {sheet}
    </AuthShell>
  );
};

const MethodCard: React.FC<{
  title: string;
  sub: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}> = ({ title, sub, selected, disabled, onPress }) => (
  <Pressable
    onPress={onPress}
    disabled={disabled}
    style={({ pressed }) => [styles.option, selected && !disabled && styles.optionOn, pressed && styles.pressed]}
    accessibilityRole="radio"
    accessibilityState={{ selected: selected && !disabled, disabled }}
    accessibilityLabel={`${title}. ${sub}`}
  >
    <View style={[styles.radio, selected && !disabled && styles.radioOn]}>
      {selected && !disabled ? <View style={styles.radioDot} /> : null}
    </View>
    <View style={styles.flex}>
      <Text style={[styles.cardTitle, disabled && styles.textOff]}>{title}</Text>
      <Text style={styles.cardSub}>{sub}</Text>
    </View>
  </Pressable>
);

const glass = {
  borderRadius: 18,
  backgroundColor: 'rgba(255,255,255,0.56)',
  borderWidth: 1.5,
  borderColor: 'rgba(255,255,255,0.75)',
} as const;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.7 },

  options: { gap: 12 },
  option: { ...glass, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, minHeight: 72 },
  optionOn: { backgroundColor: '#FFFFFF', borderColor: A.blue },
  radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, borderColor: '#CED3DF', alignItems: 'center', justifyContent: 'center' },
  radioOn: { borderColor: A.blue, backgroundColor: A.blue },
  radioDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#FFFFFF' },
  cardTitle: { color: A.ink, fontSize: 16, fontFamily: fonts.medium },
  cardSub: { color: A.slate, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, marginTop: 2 },
  textOff: { color: A.faint },

  card: { ...glass, padding: 16 },
  overline: { color: A.slate, fontSize: 13, letterSpacing: 0.52, textTransform: 'uppercase', fontFamily: fonts.medium },
  key: { color: A.ink, fontSize: 19, lineHeight: 28, letterSpacing: 1, fontFamily: fonts.medium, fontVariant: ['tabular-nums'], marginTop: 8 },
  copy: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44, marginTop: 4 },
  copyText: { color: A.blue600, fontSize: 14, fontFamily: fonts.medium },

  codesCard: { padding: 16 },
  codes: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 12 },
  code: { width: '50%', color: A.ink, fontSize: 16, lineHeight: 24, letterSpacing: 0.5, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },
  tickCard: { marginTop: 16 },

  secondary: {
    height: 52,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 16,
  },
  secondaryText: { color: A.ink, fontSize: 16, fontFamily: fonts.medium },

  note: { marginTop: 16, padding: 16, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.6)' },
  noteText: { color: A.slate, fontSize: 14, lineHeight: 21, fontFamily: fonts.regular },

  hero: { alignItems: 'center', marginTop: 32 },
  heroTile: { width: 88, height: 88, borderRadius: 24, backgroundColor: '#F1F5FF', alignItems: 'center', justifyContent: 'center' },
  heroImg: { width: 60, height: 60, resizeMode: 'contain' },
  heroTitle: { color: A.ink, fontSize: 26, lineHeight: 32, letterSpacing: -0.52, fontFamily: fonts.medium, marginTop: 20, textAlign: 'center' },
  heroSub: { color: A.slate, fontSize: 16, lineHeight: 24, fontFamily: fonts.regular, marginTop: 8, textAlign: 'center', paddingHorizontal: 8 },
});
