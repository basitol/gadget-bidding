import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Alert, Image, TextInput } from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { BottomSheet } from '../../components';
import { SocialAuthButtons } from '../../components/auth';
import { SocialAuthResult } from '../../components/auth/SocialAuthButtons';
import {
  A,
  AuthButton,
  AuthShell,
  AuthTitle,
  BackupCodeField,
  CodeBoxes,
  Field,
  PasswordField,
  TextField,
  TextLink,
  authStyles,
  isBackupCode,
} from '../../components/auth/GlassAuthKit';
import { AuthStackParamList } from '../../navigation/AuthNavigator';
import { fonts } from '../../constants';
import { useAuthStore } from '../../store';
import type { TwoFactorChallenge } from '../../store/authStore';
import { useToastStore } from '../../store/toastStore';
import { authService } from '../../services';
import { isValidNigerianPhone, isValidEmail, formatToInternational } from '../../utils';

type LoginScreenProps = {
  navigation: NativeStackNavigationProp<AuthStackParamList, 'Login'>;
  route: RouteProp<AuthStackParamList, 'Login'>;
};

const toast = (m: string, t: 'success' | 'error' = 'error') => useToastStore.getState().show(m, t);

/** Accounts made before email sign-up used a phone number; still let those log in. */
const normalizeIdentifier = (value: string) => {
  const v = value.trim();
  return v.includes('@') ? v.toLowerCase() : formatToInternational(v);
};
const identifierError = (value: string): string | null => {
  const v = value.trim();
  if (!v) return null;
  if (v.includes('@')) return isValidEmail(v) ? null : 'Check your email address. It looks incomplete.';
  return isValidNigerianPhone(v) ? null : 'Enter the email you signed up with.';
};

export const LoginScreen: React.FC<LoginScreenProps> = ({ navigation, route }) => {
  const interfaceType = route.params.interfaceType;
  const seller = interfaceType === 'seller';

  const [identifier, setIdentifier] = useState(route.params.email ?? '');
  // Latest text for the blur check (a quick tap away can blur before the last keystroke renders).
  const identifierRef = useRef(route.params.email ?? '');
  const [password, setPassword] = useState('');
  const [idError, setIdError] = useState<string | null>(null);
  const passwordRef = useRef<TextInput>(null);

  const { login, completeTwoFactor, socialLogin, isLoading, error, clearError } = useAuthStore();
  // 2-step sign-in: password (or Google/Apple) accepted, waiting for the code.
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(route.params.challenge ?? null);
  const [code, setCode] = useState('');
  /** A wrong code is shown inside the code sheet (a toast would sit behind its dimmed backdrop). */
  const [codeError, setCodeError] = useState<string | null>(null);
  /** Authenticator accounts can type a backup code instead (lost or new phone). */
  const [backup, setBackup] = useState(false);
  // Each new challenge (or closing the sheet) starts on the 6-digit code again.
  useEffect(() => setBackup(false), [challenge]);
  const codeReady = (value: string) => (backup ? isBackupCode(value) : value.length === 6);

  // A Google/Apple sign-in on the sign-up screens that needs the code lands here with it.
  const routedChallenge = route.params.challenge;
  useEffect(() => {
    if (routedChallenge) {
      setCode('');
      setChallenge(routedChallenge);
    }
  }, [routedChallenge]);

  // authStore.error is global; show it once here, then clear it so it can't leak to another screen.
  useEffect(() => {
    if (error) {
      toast(error);
      clearError();
    }
  }, [error, clearError]);

  const canSubmit = !!identifier.trim() && password.length > 0 && !identifierError(identifier);

  const handleUnverifiedAccount = async (formatted: string) => {
    try {
      const response = await authService.resendOtp(formatted);
      if (!response.data?.verification_id) throw new Error("We couldn't send a code. Try again.");
      navigation.navigate('OtpVerification', {
        phone_number: response.data.phone_number,
        email: response.data.email || '',
        verification_id: response.data.verification_id,
        isNewUser: true,
        interfaceType,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : "We couldn't send a code. Try again.");
    }
  };

  const handleLogin = async () => {
    clearError();
    const problem = identifierError(identifier);
    setIdError(problem);
    if (problem || !canSubmit) return;

    const formatted = normalizeIdentifier(identifier);
    try {
      const pending = await login(formatted, password, interfaceType);
      if (pending) {
        setCode('');
        setChallenge(pending);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "That didn't work. Check your details and try again.";
      if (message.toLowerCase().includes('verify your account')) {
        Alert.alert('Confirm your account first', "We'll send you a new code to finish setting it up.", [
          { text: 'Not now', style: 'cancel' },
          { text: 'Send code', onPress: () => handleUnverifiedAccount(formatted) },
        ]);
        return;
      }
      toast(message);
    }
  };

  const submitCode = async (value = code) => {
    if (!challenge || !codeReady(value)) return;
    setCodeError(null);
    try {
      // A backup code goes as its 10 letters and digits ("ABCD EFGH-JK" → "abcdefghjk").
      const otp = backup ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : value;
      await completeTwoFactor(challenge.verification_id, otp, interfaceType);
      setChallenge(null);
    } catch (err) {
      // A mistyped backup code stays so it can be fixed; the six boxes start again.
      if (!backup) setCode('');
      const message = err instanceof Error ? err.message : "That code didn't match. Try again.";
      // Five wrong codes end the challenge: close the sheet so they sign in again for a new one.
      if (/^Too many wrong codes/.test(message)) {
        setChallenge(null);
        toast(message);
        return;
      }
      setCodeError(message);
    }
  };

  const handleSocialSuccess = useCallback(
    async (result: SocialAuthResult) => {
      clearError();
      try {
        const pending = await socialLogin(result.provider, result.idToken, interfaceType);
        if (pending) {
          setCode('');
          setChallenge(pending);
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : "That didn't work. Try again.");
      }
    },
    [clearError, socialLogin, interfaceType]
  );

  const goBack = () => (navigation.canGoBack() ? navigation.goBack() : navigation.navigate('Splash'));

  const challengeCopy =
    challenge?.method === 'totp'
      ? 'Enter the 6-digit code from your authenticator app.'
      : challenge?.method === 'sms'
        ? `We texted a 6-digit code to ${challenge.phone_hint ?? 'your phone'}.`
        : `We emailed a 6-digit code to ${challenge?.email_hint ?? 'your email'}. It works for 10 minutes.`;

  const challengeSheet = (
    <BottomSheet
      visible={!!challenge}
      onClose={() => {
        setChallenge(null);
        setCodeError(null);
      }}
    >
      <Text style={styles.codeTitle}>{backup ? 'Use a backup code' : 'Enter your sign-in code'}</Text>
      <Text style={styles.codeSub}>
        {backup ? 'Type one of the codes you saved when you set up 2-step sign-in. Each works once.' : challengeCopy}
      </Text>
      {backup ? (
        <BackupCodeField
          value={code}
          onChange={value => {
            setCode(value);
            if (codeError) setCodeError(null);
          }}
          onSubmit={submitCode}
          error={codeError}
        />
      ) : (
        <>
          <CodeBoxes
            value={code}
            onChange={value => {
              setCode(value);
              if (codeError) setCodeError(null);
            }}
            onComplete={submitCode}
            error={!!codeError}
          />
          {codeError ? (
            <Text style={authStyles.error} accessibilityRole="alert">
              {codeError}
            </Text>
          ) : null}
        </>
      )}
      <View style={styles.codeButton}>
        <AuthButton label="Log in" onPress={() => submitCode()} disabled={!codeReady(code)} busy={isLoading && !!challenge} />
      </View>
      {challenge?.method === 'totp' ? (
        <TextLink
          label={backup ? 'Use the app instead' : 'Use a backup code'}
          onPress={() => {
            setBackup(b => !b);
            setCode('');
            setCodeError(null);
          }}
          style={styles.codeAlt}
        />
      ) : null}
    </BottomSheet>
  );

  const passwordField = (
    <Field label="Password">
      <PasswordField
        ref={passwordRef}
        value={password}
        onChangeText={setPassword}
        placeholder={seller ? undefined : 'Your password'}
        autoComplete="password"
        textContentType="password"
        returnKeyType="go"
        onSubmitEditing={handleLogin}
        textToggle={seller}
      />
    </Field>
  );

  const emailField = (
    <Field label={seller ? 'Business email' : 'Email'} error={idError}>
      <TextField
        value={identifier}
        onChangeText={t => {
          identifierRef.current = t;
          setIdentifier(t);
          if (idError) setIdError(null);
        }}
        onBlur={() => setIdError(identifierError(identifierRef.current))}
        placeholder={seller ? 'you@yourshop.com' : 'you@example.com'}
        keyboardType="email-address"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        autoComplete="email"
        textContentType="username"
        returnKeyType="next"
        onSubmitEditing={() => passwordRef.current?.focus()}
        invalid={!!idError}
      />
    </Field>
  );

  const forgot = (
    <TextLink
      label="Forgot password?"
      onPress={() =>
        navigation.navigate('ResetPassword', {
          interfaceType,
          email: identifier.includes('@') ? identifier.trim() : undefined,
        })
      }
      style={styles.forgot}
    />
  );

  if (seller) {
    return (
      <AuthShell
        title="Seller log in"
        onBack={goBack}
        footer={
          <>
            <AuthButton label="Log in" onPress={handleLogin} disabled={!canSubmit} busy={isLoading && !challenge} />
            <TextLink label="New here? Apply to sell" muted onPress={() => navigation.navigate('SellWithUs')} style={styles.apply} />
            <TextLink
              label="Added to a store team? Set up your sign-in"
              muted
              onPress={() => navigation.navigate('StaffJoin', identifier.includes('@') ? { email: identifier.trim() } : undefined)}
              style={styles.team}
            />
          </>
        }
      >
        <View style={styles.sellerBrand}>
          <Image source={require('../../../assets/brand/logo-mark.png')} style={styles.mark} accessibilityLabel="Gadgets Bidding" />
          <View style={styles.chip}>
            <Text style={styles.chipText}>Seller account</Text>
          </View>
        </View>
        <AuthTitle title="Welcome back" sub="Log in with your business email, or the email your store added you with." />
        {emailField}
        {passwordField}
        {forgot}
        <View style={styles.note}>
          <Text style={styles.noteText}>
            Seller and buyer accounts are separate. Want to buy?{' '}
            <Text
              style={styles.noteLink}
              accessibilityRole="link"
              onPress={() => navigation.replace('Login', { interfaceType: 'buyer' })}
            >
              Log in as a buyer
            </Text>
            .
          </Text>
        </View>
        {challengeSheet}
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Log in" onBack={goBack}>
      <Image
        source={require('../../../assets/brand/logo-wordmark.png')}
        style={styles.wordmark}
        accessibilityLabel="Gadgets Bidding"
      />
      <AuthTitle title="Welcome back" sub="Log in to keep bidding and track your orders." />

      {emailField}
      {passwordField}
      {forgot}

      <AuthButton label="Log in" onPress={handleLogin} disabled={!canSubmit} busy={isLoading && !challenge} />

      <Text style={styles.or}>or</Text>

      <SocialAuthButtons layout="stacked" onSuccess={handleSocialSuccess} onError={m => Alert.alert('Log in', m)} />

      <Text style={styles.newHere}>
        New here?{' '}
        <Text style={styles.newHereLink} accessibilityRole="link" onPress={() => navigation.navigate('SignUp')}>
          Create an account
        </Text>
      </Text>

      {challengeSheet}
    </AuthShell>
  );
};

const styles = StyleSheet.create({
  wordmark: { width: 170, height: 37, resizeMode: 'contain', alignSelf: 'center', marginTop: 4, marginBottom: 28 },
  forgot: { alignSelf: 'flex-end', marginTop: -4, marginBottom: 24 },
  or: { color: A.muted, fontSize: 13, fontFamily: fonts.regular, textAlign: 'center', marginVertical: 16 },
  newHere: { color: A.muted, fontSize: 14, fontFamily: fonts.regular, textAlign: 'center', marginTop: 20 },
  newHereLink: { color: A.blue600, fontFamily: fonts.medium },
  sellerBrand: { alignItems: 'center', gap: 12, marginTop: 4, marginBottom: 28 },
  mark: { width: 64, height: 64, borderRadius: 16 },
  chip: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 10, backgroundColor: '#F5F2FF', borderWidth: 1, borderColor: 'rgba(124,104,232,0.12)' },
  chipText: { color: '#7C68E8', fontSize: 13, fontFamily: fonts.medium },
  note: { padding: 16, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.6)' },
  noteText: { color: A.slate, fontSize: 14, lineHeight: 21, fontFamily: fonts.regular },
  noteLink: { color: A.blue600, fontFamily: fonts.medium },
  apply: { alignSelf: 'center', marginTop: 16, marginBottom: 4 },
  team: { alignSelf: 'center', marginTop: 12, marginBottom: 4 },
  codeTitle: { color: A.ink, fontSize: 19, fontFamily: fonts.medium },
  codeSub: { color: A.muted, fontSize: 14, lineHeight: 20, fontFamily: fonts.regular, marginTop: 6, marginBottom: 16 },
  codeButton: { marginTop: 20 },
  codeAlt: { alignSelf: 'center', marginTop: 16, paddingVertical: 4 },
});
