import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { G, GlassCard, SectionLabel } from '../glass';
import { fonts } from '../../constants';
import { meService } from '../../services';
import type { LinkedSignIn } from '../../services/me.service';
import { useToastStore } from '../../store/toastStore';
import { requestSocialIdToken } from './SocialAuthButtons';

/**
 * "Sign in with" Google / Apple rows (Password & security for buyers, 2-step sign-in for sellers).
 *
 * Google or Apple only joins an existing account by itself when both sides have verified the email;
 * otherwise the person signs in with their password and links it here. Linking adds a way in, so it
 * asks "Confirm it's you" first (`confirm` comes from the screen's useConfirmItsYou, whose sheet the
 * screen renders), then the Google / Apple prompt.
 */

type Provider = 'google' | 'apple';
const NAME: Record<Provider, string> = { google: 'Google', apple: 'Apple' };
const ICON: Record<Provider, 'logo-google' | 'logo-apple'> = { google: 'logo-google', apple: 'logo-apple' };

const toast = (msg: string, type: 'success' | 'error' = 'success') => useToastStore.getState().show(msg, type);
const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

export const LinkedSignIns: React.FC<{ confirm: (why: string) => Promise<string | null> }> = ({ confirm }) => {
  const [accounts, setAccounts] = useState<LinkedSignIn[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<Provider | null>(null);
  const providers: Provider[] = Platform.OS === 'ios' ? ['google', 'apple'] : ['google'];

  const load = useCallback(() => {
    setFailed(false);
    meService
      .linkedSignIns()
      .then(r => setAccounts(r.accounts))
      .catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);

  const link = async (provider: Provider) => {
    if (busy) return;
    const token = await confirm(`to link ${NAME[provider]}`);
    if (!token) return;
    setBusy(provider);
    try {
      const identity = await requestSocialIdToken(provider);
      if (!identity) return;
      const r = await meService.linkSignIn(provider, identity.idToken, token);
      setAccounts(r.accounts);
      toast(`${NAME[provider]} is linked. You can sign in with it now.`);
    } catch (e) {
      toast(errText(e, `We couldn't link ${NAME[provider]}. Try again.`), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={styles.wrap}>
      <SectionLabel>Sign in with</SectionLabel>
      <GlassCard style={styles.group}>
        {providers.map((provider, i) => {
          const linked = accounts?.find(a => a.provider === provider);
          const last = i === providers.length - 1;
          return (
            <View key={provider} style={[styles.row, !last && styles.divider]}>
              <Ionicons name={ICON[provider]} size={20} color={G.slate} />
              <View style={styles.flex}>
                <Text style={styles.title}>{NAME[provider]}</Text>
                <Text style={styles.sub} numberOfLines={1}>
                  {accounts === null
                    ? failed
                      ? "Couldn't load this"
                      : 'Checking…'
                    : linked
                      ? `Linked${linked.email ? ` · ${linked.email}` : ''}`
                      : 'Not linked'}
                </Text>
              </View>
              {busy === provider ? (
                <ActivityIndicator color={G.blue} />
              ) : failed && accounts === null ? (
                <Pressable onPress={load} hitSlop={8} accessibilityRole="button" accessibilityLabel="Try again">
                  <Text style={styles.link}>Try again</Text>
                </Pressable>
              ) : accounts && !linked ? (
                <Pressable
                  onPress={() => link(provider)}
                  disabled={busy !== null}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Link ${NAME[provider]}`}
                >
                  <Text style={styles.link}>Link</Text>
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </GlassCard>
      <Text style={styles.help}>
        Link Google{Platform.OS === 'ios' ? ' or Apple' : ''} to sign in with it as well as your password. We'll ask you to
        confirm it's you first.
      </Text>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: { marginTop: 8 },
  group: { overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, minHeight: 64, paddingVertical: 12 },
  divider: { borderBottomWidth: 1, borderBottomColor: 'rgba(28,31,42,0.05)' },
  flex: { flex: 1 },
  title: { color: G.ink, fontSize: 16, fontFamily: fonts.medium },
  sub: { color: G.muted, fontSize: 13, fontFamily: fonts.regular, marginTop: 2, lineHeight: 18 },
  link: { color: G.blue600, fontSize: 14, fontFamily: fonts.medium },
  help: { color: G.muted, fontSize: 13, fontFamily: fonts.regular, marginTop: 8, lineHeight: 19 },
});
