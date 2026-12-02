import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { BottomSheet } from '../motion';
import { A, AuthButton, BackupCodeField, CodeBoxes, Field, PasswordField, TextLink, authStyles, isBackupCode } from './GlassAuthKit';
import { fonts } from '../../constants';
import { authService } from '../../services';
import type { ReauthOptions, ReauthStep } from '../../services/auth.service';

/**
 * "Confirm it's you" before a sensitive change (changing the email or phone, 2-step, deleting the
 * account): the password, then the 2-step code when it's on. Accounts made with Google or Apple can
 * have a code emailed instead of the password. The same sheet, password field and code boxes as Log in.
 *
 *   const { confirm, sheet } = useConfirmItsYou();
 *   const token = await confirm('to delete your account');   // null when they close it
 *   if (token) await meService.deleteAccount(token);
 *   …render {sheet}
 *
 * The server's token works for a few minutes on this phone's session; it's reused within that time
 * (e.g. "Send a new code" during a 2-step set-up) instead of asking again.
 */

type Challenge = Extract<ReauthStep, { code_required: true }>;
type Start = { password: string } | { email_code: true };

const codeCopy = (c: Challenge) =>
  c.method === 'totp'
    ? 'Enter the 6-digit code from your authenticator app.'
    : c.method === 'sms'
      ? `We texted a 6-digit code to ${c.phone_hint ?? 'your phone'}.`
      : `We emailed a 6-digit code to ${c.email_hint ?? 'your email'}. It works for 10 minutes.`;

const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

const ConfirmItsYouSheet: React.FC<{
  visible: boolean;
  /** "to delete your account" */
  purpose: string;
  onDone: (token: string | null, expiresIn?: number) => void;
}> = ({ visible, purpose, onDone }) => {
  const [options, setOptions] = useState<ReauthOptions | null>(null);
  const [password, setPassword] = useState('');
  const [start, setStart] = useState<Start | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Authenticator accounts can type a backup code instead (e.g. moving 2-step after losing the phone). */
  const [backup, setBackup] = useState(false);
  const codeReady = (value: string) => (backup ? isBackupCode(value) : value.length === 6);

  useEffect(() => {
    if (!visible) return;
    setPassword('');
    setStart(null);
    setChallenge(null);
    setCode('');
    setError(null);
    setBackup(false);
    setOptions(null);
    authService
      .reauthOptions()
      .then(setOptions)
      .catch(() => setOptions(null));
  }, [visible]);

  const handle = (step: ReauthStep) => {
    if (step.code_required) {
      setChallenge(step);
      setCode('');
    } else {
      onDone(step.reauth_token, step.expires_in);
    }
  };

  const begin = async (how: Start) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setStart(how);
      handle(await authService.reauth(how));
    } catch (e) {
      setError(errText(e, "That didn't work. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (value = code) => {
    if (!challenge || !codeReady(value) || busy) return;
    setBusy(true);
    setError(null);
    try {
      // A backup code goes as its 10 letters and digits ("ABCD EFGH-JK" → "abcdefghjk").
      const sent = backup ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : value;
      handle(await authService.reauth({ reauth_id: challenge.reauth_id, code: sent }));
    } catch (e) {
      // A mistyped backup code stays so it can be fixed; the six boxes start again.
      if (!backup) setCode('');
      setError(errText(e, "That code didn't match. Try again."));
    } finally {
      setBusy(false);
    }
  };

  // A new code (or, for the authenticator app, back to the password) starts the check again.
  const again = () => {
    setCode('');
    setBackup(false);
    if (start && challenge?.method !== 'totp') return begin(start);
    setChallenge(null);
    setError(null);
  };

  return (
    <BottomSheet visible={visible} onClose={() => !busy && onDone(null)}>
      {!challenge ? (
        <>
          <Text style={styles.title}>Confirm it's you</Text>
          <Text style={styles.sub}>Enter your password {purpose}.</Text>
          <Field label="Your password" error={error}>
            <PasswordField
              value={password}
              onChangeText={t => {
                setPassword(t);
                if (error) setError(null);
              }}
              autoFocus
              autoComplete="current-password"
              textContentType="password"
              returnKeyType="go"
              onSubmitEditing={() => password && begin({ password })}
              invalid={!!error}
              accessibilityLabel="Your password"
            />
          </Field>
          <AuthButton label="Continue" onPress={() => begin({ password })} disabled={!password} busy={busy} />
          {options?.email_code ? (
            <TextLink
              label="Signed up with Google or Apple? Email me a code instead"
              onPress={() => begin({ email_code: true })}
              style={styles.alt}
            />
          ) : null}
        </>
      ) : (
        <>
          <Text style={styles.title}>{backup ? 'Use a backup code' : 'Enter the code'}</Text>
          <Text style={styles.sub}>
            {backup ? 'Type one of the codes you saved when you set up 2-step sign-in. Each works once.' : codeCopy(challenge)}
          </Text>
          {backup ? (
            <BackupCodeField
              value={code}
              onChange={v => {
                setCode(v);
                if (error) setError(null);
              }}
              onSubmit={submitCode}
              error={error}
            />
          ) : (
            <>
              <CodeBoxes value={code} onChange={setCode} onComplete={submitCode} error={!!error} />
              {error ? (
                <Text style={authStyles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </>
          )}
          <View style={styles.button}>
            <AuthButton label="Confirm" onPress={() => submitCode()} disabled={!codeReady(code)} busy={busy} />
          </View>
          {challenge.method === 'totp' ? (
            <TextLink
              label={backup ? 'Use the app instead' : 'Use a backup code'}
              onPress={() => {
                setBackup(b => !b);
                setCode('');
                setError(null);
              }}
              style={styles.alt}
            />
          ) : null}
          <TextLink
            label={challenge.method === 'totp' ? 'Start again' : 'Send a new code'}
            onPress={again}
            style={styles.alt}
            muted
          />
        </>
      )}
    </BottomSheet>
  );
};

export function useConfirmItsYou() {
  const [purpose, setPurpose] = useState<string | null>(null);
  const resolver = useRef<((token: string | null) => void) | null>(null);
  const last = useRef<{ token: string; until: number } | null>(null);

  const confirm = useCallback((why: string): Promise<string | null> => {
    if (last.current && last.current.until > Date.now()) return Promise.resolve(last.current.token);
    return new Promise(resolve => {
      resolver.current = resolve;
      setPurpose(why);
    });
  }, []);

  const done = useCallback((token: string | null, expiresIn?: number) => {
    // Reuse it a little short of the server's limit.
    if (token && expiresIn) last.current = { token, until: Date.now() + Math.max(0, expiresIn - 30) * 1000 };
    resolver.current?.(token);
    resolver.current = null;
    setPurpose(null);
  }, []);

  const sheet = <ConfirmItsYouSheet visible={purpose !== null} purpose={purpose ?? ''} onDone={done} />;
  return { confirm, sheet };
}

const styles = StyleSheet.create({
  title: { color: A.ink, fontSize: 19, fontFamily: fonts.medium },
  sub: { color: A.muted, fontSize: 14, lineHeight: 20, fontFamily: fonts.regular, marginTop: 6, marginBottom: 16 },
  button: { marginTop: 20 },
  alt: { alignSelf: 'center', marginTop: 16, paddingVertical: 4 },
});
