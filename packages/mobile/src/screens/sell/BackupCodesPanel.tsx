import React from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { usePreventRemove, type NavigationAction } from '@react-navigation/native';
import { A } from '../../components/auth/GlassAuthKit';
import { GlassCard } from '../../components/glass';
import { fonts } from '../../constants';
import { useToastStore } from '../../store/toastStore';
import { TickRow } from './listing/kit';

/**
 * 2-step backup codes shown once: the codes, Copy all codes, where to keep them, and the tick before
 * Continue. Used by the 2-step set-up (first codes) and the 2-step screen (a new set). The codes live
 * only in the screen's memory; nothing is saved on the phone.
 */

// RN core still ships its clipboard module (deprecated, but no extra native dependency or rebuild).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Clipboard: { setString(value: string): void } = require('react-native/Libraries/Components/Clipboard/Clipboard').default;

/** Screen readers spell a backup code out instead of trying to say it. */
const spell = (code: string) => code.replace(/-/g, '').split('').join(' ');

export const BackupCodesPanel: React.FC<{ codes: string[]; saved: boolean; onToggleSaved: () => void }> = ({
  codes,
  saved,
  onToggleSaved,
}) => {
  const copyCodes = () => {
    Clipboard.setString(codes.join('\n'));
    useToastStore.getState().show('Codes copied', 'success');
  };

  return (
    <>
      <GlassCard style={styles.codesCard}>
        <View style={styles.codes}>
          {codes.map(c => (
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
        <TickRow label="I've saved these somewhere safe" on={saved} onToggle={onToggleSaved} last plain />
      </GlassCard>
    </>
  );
};

/** Back or swipe while the codes aren't saved: ask first, they won't be shown again. */
export const useKeepCodesGuard = (
  active: boolean,
  navigation: { dispatch: (action: NavigationAction) => void },
  body = "We won't show them again. If you lose your phone, a backup code is how you sign in."
) =>
  usePreventRemove(active, ({ data }) =>
    Alert.alert('Leave without saving your codes?', body, [
      { text: 'Stay', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: () => navigation.dispatch(data.action) },
    ])
  );

const styles = StyleSheet.create({
  pressed: { opacity: 0.7 },
  codesCard: { padding: 16 },
  codes: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 12 },
  code: { width: '50%', color: A.ink, fontSize: 16, lineHeight: 24, letterSpacing: 0.5, fontFamily: fonts.medium, fontVariant: ['tabular-nums'] },
  copy: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44, marginTop: 4 },
  copyText: { color: A.blue600, fontSize: 14, fontFamily: fonts.medium },
  note: { marginTop: 16, padding: 16, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.6)' },
  noteText: { color: A.slate, fontSize: 14, lineHeight: 21, fontFamily: fonts.regular },
  tickCard: { marginTop: 16 },
});
