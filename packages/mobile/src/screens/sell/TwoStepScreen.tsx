import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, type NavigationAction } from '@react-navigation/native';
import { A, AuthButton, AuthShell, AuthTitle } from '../../components/auth/GlassAuthKit';
import { useConfirmItsYou } from '../../components/auth/ConfirmItsYou';
import { LinkedSignIns } from '../../components/auth/LinkedSignIns';
import { GlassCard, MenuRow, PrimaryButton } from '../../components/glass';
import { fonts } from '../../constants';
import { authService } from '../../services';
import type { TwoFactorMethod, TwoFactorStatus } from '../../services/auth.service';
import { useToastStore } from '../../store/toastStore';
import { BackupCodesPanel, useKeepCodesGuard } from './BackupCodesPanel';
import { TINT } from './onboarding/kit';

/**
 * Store › 2-step sign-in (route 'TwoStep'): how codes come, backup codes left, and, once it's on,
 * "Move to a new phone" (the set-up again: new key, new backup codes) and "Make new backup codes"
 * ("Confirm it's you", then the codes shown once). A seller who lost their phone signs in with a
 * backup code and comes here.
 */

const toast = (m: string) => useToastStore.getState().show(m, 'error');
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const methodCopy = (method: TwoFactorMethod, s: TwoFactorStatus) =>
  method === 'totp'
    ? { title: 'Authenticator app', sub: 'Codes come from the app on your phone' }
    : method === 'sms'
      ? { title: 'Text message', sub: s.sms_phone_hint ? `Codes sent to ${s.sms_phone_hint}` : 'Codes sent to your phone' }
      : { title: 'Emailed code', sub: s.email_hint ? `Codes sent to ${s.email_hint}` : 'Codes sent to your email' };

/** Few or no backup codes left: say so, with what to do. */
const lowCodesNote = (left: number, total: number) =>
  total === 0
    ? "You don't have backup codes yet. Make a set so you can still sign in if you lose your phone."
    : left === 0
      ? "You've used all your backup codes. Make a new set so you can still sign in if you lose your phone."
      : left <= 2
        ? `Only ${plural(left, 'backup code')} left. Make a new set so you don't run out.`
        : null;

type Nav = { goBack: () => void; navigate: (route: 'TwoStepSetup') => void; dispatch: (action: NavigationAction) => void };

export const TwoStepScreen: React.FC<{ navigation: Nav }> = ({ navigation }) => {
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A new set: only in memory, shown once.
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const { confirm: confirmItsYou, sheet } = useConfirmItsYou();
  const showingCodes = codes.length > 0;

  useKeepCodesGuard(
    showingCodes && !saved,
    navigation,
    "Your old codes have stopped working and we won't show these again. If you lose your phone, a backup code is how you sign in."
  );

  const load = useCallback(async () => {
    setFailed(null);
    try {
      setStatus(await authService.getTwoFactor());
    } catch (e) {
      setFailed(errText(e, "Couldn't load 2-step sign-in"));
    }
  }, []);

  // Also on the way back from "Move to a new phone": the new method and a full set of codes.
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  const makeCodes = async () => {
    if (busy) return;
    const token = await confirmItsYou('to make new backup codes');
    if (!token) return;
    setBusy(true);
    try {
      const next = await authService.newBackupCodes(token);
      setSaved(false);
      setCodes(next);
    } catch (e) {
      toast(errText(e, "We couldn't make new codes. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const done = () => {
    setCodes([]);
    setSaved(false);
    load();
  };

  const on = !!status?.enabled && !!status.method;
  const isApp = on && status?.method === 'totp';
  const total = status?.backup_codes_total;
  const left = status?.backup_codes_left ?? 0;
  // An older server doesn't say how many are left: no row, no note.
  const note = isApp && total !== undefined ? lowCodesNote(left, total) : null;
  const method = on && status?.method ? methodCopy(status.method, status) : null;

  const footer = showingCodes ? (
    <AuthButton label="Done" onPress={done} disabled={!saved} />
  ) : status && !on ? (
    <AuthButton label="Turn on 2-step sign-in" onPress={() => navigation.navigate('TwoStepSetup')} />
  ) : undefined;

  return (
    <AuthShell title="2-step sign-in" onBack={() => navigation.goBack()} footer={footer}>
      {showingCodes ? (
        <>
          <AuthTitle
            title="Save your new backup codes"
            sub="Your old codes have stopped working. Each new one works once, and we won't show them again."
          />
          <BackupCodesPanel codes={codes} saved={saved} onToggleSaved={() => setSaved(v => !v)} />
        </>
      ) : !status ? (
        failed ? (
          <GlassCard style={styles.failed}>
            <Text style={styles.failedTitle}>{failed}</Text>
            {/connection|network|internet/i.test(failed) ? null : (
              <Text style={styles.failedText}>Check your connection, then try again.</Text>
            )}
            <PrimaryButton label="Try again" compact onPress={load} style={styles.retry} />
          </GlassCard>
        ) : (
          <ActivityIndicator color={A.blue} style={styles.loader} />
        )
      ) : (
        <>
          <GlassCard style={styles.card}>
            <View style={styles.statusRow}>
              <View style={styles.tile}>
                <Image source={require('../../../assets/icons/shield.png')} style={styles.tileImg} />
              </View>
              <View style={styles.flex}>
                <Text style={styles.title}>{method ? method.title : '2-step sign-in is off'}</Text>
                <Text style={styles.sub}>{method ? method.sub : 'Required before your first payout'}</Text>
              </View>
              <View style={[styles.chip, { backgroundColor: on ? TINT.green.bg : TINT.fill }]}>
                <Text style={[styles.chipText, { color: on ? TINT.green.text : A.ink }]}>{on ? 'On' : 'Off'}</Text>
              </View>
            </View>
            {isApp && total !== undefined ? (
              <View style={styles.fact} accessible accessibilityLabel={`Backup codes: ${total ? `${left} of ${total} left` : 'none yet'}`}>
                <Text style={styles.factKey}>Backup codes</Text>
                <Text style={styles.factValue}>{total ? `${left} of ${total} left` : 'None yet'}</Text>
              </View>
            ) : null}
          </GlassCard>

          {note ? (
            <View style={styles.warn} accessibilityRole="alert">
              <Text style={styles.warnText}>{note}</Text>
            </View>
          ) : null}

          {on ? (
            <>
              <Text style={styles.overline}>MANAGE</Text>
              <GlassCard style={styles.group}>
                {isApp ? (
                  <>
                    <MenuRow
                      icon="phone-portrait-outline"
                      title="Move to a new phone"
                      subtitle="Set up the authenticator app again"
                      onPress={() => navigation.navigate('TwoStepSetup')}
                    />
                    <MenuRow
                      icon="key-outline"
                      title="Make new backup codes"
                      subtitle="Your old codes stop working"
                      onPress={makeCodes}
                      last
                    />
                  </>
                ) : (
                  <MenuRow
                    icon="phone-portrait-outline"
                    title="Switch to an authenticator app"
                    subtitle="Works without signal, with backup codes"
                    onPress={() => navigation.navigate('TwoStepSetup')}
                    last
                  />
                )}
              </GlassCard>
              {busy ? <ActivityIndicator color={A.blue} style={styles.busy} /> : null}
              {isApp ? (
                <Text style={styles.help}>Lost your phone? Sign in with a backup code, then choose Move to a new phone.</Text>
              ) : null}
            </>
          ) : (
            <Text style={styles.help}>
              Each time you sign in on a new phone, we'll ask for a code too. You need it on before your first payout.
            </Text>
          )}

          <LinkedSignIns confirm={confirmItsYou} />
        </>
      )}
      {sheet}
    </AuthShell>
  );
};

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 48 },
  busy: { marginTop: 16 },

  card: { overflow: 'hidden' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 },
  tile: { width: 44, height: 44, borderRadius: 12, backgroundColor: '#F1F5FF', alignItems: 'center', justifyContent: 'center' },
  tileImg: { width: 30, height: 30, resizeMode: 'contain' },
  title: { color: A.ink, fontSize: 16, fontFamily: fonts.medium },
  sub: { color: A.slate, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, marginTop: 2 },
  chip: { height: 30, paddingHorizontal: 10, borderRadius: 9, justifyContent: 'center' },
  chipText: { fontSize: 13, fontFamily: fonts.medium },
  fact: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(28,31,42,0.08)',
  },
  factKey: { color: A.slate, fontSize: 14, fontFamily: fonts.regular },
  factValue: { color: A.ink, fontSize: 14, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },

  warn: { backgroundColor: TINT.amber.bg, borderRadius: 14, padding: 16, marginTop: 16 },
  warnText: { color: TINT.amber.text, fontSize: 14, lineHeight: 20, fontFamily: fonts.regular },

  overline: { color: A.slate, fontSize: 13, letterSpacing: 0.52, fontFamily: fonts.medium, marginTop: 32, marginBottom: 12 },
  group: { overflow: 'hidden' },
  help: { color: A.slate, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular, marginTop: 12 },

  failed: { padding: 20, alignItems: 'center', gap: 8, marginTop: 12 },
  failedTitle: { color: A.ink, fontSize: 16, fontFamily: fonts.medium, textAlign: 'center' },
  failedText: { color: A.slate, fontSize: 14, fontFamily: fonts.regular, textAlign: 'center' },
  retry: { marginTop: 8 },
});
