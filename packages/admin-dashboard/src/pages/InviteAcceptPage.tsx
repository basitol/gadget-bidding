import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { teamPasswordProblem } from '@gadget-bidding/shared';
import { ApiError, inviteApi, reauthApi, twoStepApi, type InviteDetails } from '@/api';
import { AuthField, AuthHeading, AuthLayout, AuthSubmit, authForm, authInput, authLink } from '@/components/AuthLayout';
import { Seo } from '@/components/Seo';
import { PasswordHints, SetupKey } from '@/pages/settings/shared';

type Step = 'details' | 'two-step' | 'codes';


/**
 * /invite/<token> from the invite email: check who invited them, set a name, phone and password
 * (signed in straight away), then set up 2-step sign-in with an authenticator app and save backup codes.
 */
export function InviteAcceptPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [invite, setInvite] = useState<InviteDetails | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('details');

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [setup, setSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);

  useEffect(() => {
    inviteApi
      .read(token)
      .then(r => {
        setInvite(r.data);
        setName(r.data.full_name);
      })
      .catch(e => setProblem(e instanceof ApiError ? e.message : 'This invite link doesn’t work. Ask whoever invited you to send a new one.'));
  }, [token]);

  useEffect(() => {
    if (step !== 'two-step' || setup) return;
    // Setting up 2-step needs "Confirm it's you": the password they just chose (2-step is off yet).
    reauthApi
      .step({ password })
      .then(r => {
        if (r.data.code_required) throw new Error('Sign in again to set up 2-step sign-in.');
        return twoStepApi.setupApp(r.data.reauth_token);
      })
      .then(r => setSetup(r.data))
      .catch(e => setError(e.message));
  }, [step, setup]);

  const phoneOk = /^\+?\d{10,14}$/.test(phone.replace(/[\s-]/g, ''));
  const passwordProblem = teamPasswordProblem(password);

  const accept = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (name.trim().length < 2 || !phoneOk || passwordProblem || password !== again) return;
    setBusy(true);
    setError('');
    try {
      await inviteApi.accept(token, { full_name: name.trim(), phone_number: phone.trim(), password });
      setStep('two-step');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirmApp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      // The first backup codes come with the confirm (the app's code can't be used twice).
      const r = await twoStepApi.confirmApp(code.trim(), true);
      setCodes(r.data?.backup_codes ?? []);
      setStep('codes');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That code didn’t match. Try the newest one.');
    } finally {
      setBusy(false);
    }
  };

  const toDashboard = () => navigate('/', { replace: true });

  let body;
  if (problem) {
    body = (
      <div className={authForm}>
        <AuthHeading title="This invite can’t be used">{problem}</AuthHeading>
        <Link to="/login" className={authLink}>
          Go to sign in
        </Link>
      </div>
    );
  } else if (!invite) {
    body = <div aria-busy aria-label="Checking your invite" className="h-64 animate-pulse rounded-[18px] bg-fill" />;
  } else if (step === 'details') {
    const nameError = touched && name.trim().length < 2 ? 'Add your full name.' : '';
    const phoneError = touched && !phoneOk ? 'Enter your phone number, like 0803 123 4567.' : '';
    const pwError = touched && passwordProblem ? passwordProblem : touched && password !== again ? 'The passwords don’t match.' : '';
    body = (
      <form onSubmit={accept} noValidate className={authForm}>
        <AuthHeading title="Join the team">
          {invite.invited_by ? `${invite.invited_by.split(' ')[0]} invited you` : 'You’re invited'} as {invite.role.name}.{' '}
          {invite.role.description}.
        </AuthHeading>
        <AuthField id="invite-email" label="Work email">
          <input id="invite-email" value={invite.email} readOnly className={`${authInput} bg-fill text-slate`} />
        </AuthField>
        <AuthField id="invite-name" label="Full name" error={nameError || undefined}>
          <input
            id="invite-name"
            autoComplete="name"
            value={name}
            onChange={e => setName(e.target.value)}
            aria-invalid={!!nameError}
            aria-describedby={nameError ? 'invite-name-error' : undefined}
            className={authInput}
          />
        </AuthField>
        <AuthField id="invite-phone" label="Phone number" error={phoneError || undefined}>
          <input
            id="invite-phone"
            type="tel"
            autoComplete="tel"
            placeholder="0803 123 4567"
            value={phone}
            onChange={e => setPhone(e.target.value)}
            aria-invalid={!!phoneError}
            aria-describedby={phoneError ? 'invite-phone-error' : undefined}
            className={authInput}
          />
        </AuthField>
        <AuthField id="invite-password" label="Password" error={pwError || undefined}>
          <div className="relative">
            <input
              id="invite-password"
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              aria-invalid={!!pwError}
              aria-describedby={pwError ? 'invite-password-error' : undefined}
              className={`${authInput} pr-12`}
            />
            <button
              type="button"
              onClick={() => setShow(s => !s)}
              aria-label={show ? 'Hide password' : 'Show password'}
              className="absolute right-[5px] top-[5px] grid size-10 place-items-center rounded-[10px] text-slate hover:text-ink focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </AuthField>
        <AuthField id="invite-again" label="Type it again">
          <input
            id="invite-again"
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            value={again}
            onChange={e => setAgain(e.target.value)}
            className={authInput}
          />
        </AuthField>
        <PasswordHints password={password} again={again} />
        {error ? (
          <p role="alert" className="text-[14px] text-[#D9536A]">
            {error}
          </p>
        ) : null}
        <AuthSubmit busy={busy}>{busy ? 'Setting up…' : 'Create my account'}</AuthSubmit>
      </form>
    );
  } else if (step === 'two-step') {
    body = (
      <form onSubmit={confirmApp} noValidate className={authForm}>
        <AuthHeading title="Set up 2-step sign-in">
          Everyone on the team uses an authenticator app (Google Authenticator, Microsoft Authenticator or 1Password). Scan this QR code with it.
        </AuthHeading>
        {setup ? (
          <SetupKey setup={setup} />
        ) : (
          <div aria-busy aria-label="Making your key" className="h-[172px] animate-pulse rounded-[12px] bg-fill" />
        )}
        <AuthField id="invite-code" label="The 6-digit code the app shows" error={error || undefined}>
          <input
            id="invite-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={e => {
              setCode(e.target.value.replace(/\D/g, ''));
              setError('');
            }}
            aria-invalid={!!error}
            aria-describedby={error ? 'invite-code-error' : undefined}
            className={`${authInput} tracking-[0.4em] tabular-nums`}
          />
        </AuthField>
        <AuthSubmit busy={busy} disabled={!setup || code.length !== 6}>
          {busy ? 'Checking…' : 'Turn on 2-step sign-in'}
        </AuthSubmit>
        <button type="button" onClick={toDashboard} className={`${authLink} self-start`}>
          Do this later (money pages stay closed)
        </button>
      </form>
    );
  } else {
    const text = codes?.join('\n') ?? '';
    body = (
      <form
        className={authForm}
        onSubmit={e => {
          e.preventDefault();
          toDashboard();
        }}
      >
        <AuthHeading title="Save your backup codes">
          Use one to sign in if you don’t have your phone. Each works once, and we won’t show them again.
        </AuthHeading>
        <ul className="grid grid-cols-2 gap-2 rounded-[12px] bg-fill p-4 font-mono text-[15px] tabular-nums text-ink">
          {codes?.map(c => <li key={c}>{c}</li>)}
        </ul>
        <button
          type="button"
          className={`${authLink} self-start`}
          onClick={() => navigator.clipboard?.writeText(text).then(() => toast.success('Codes copied'))}
        >
          Copy codes
        </button>
        <AuthSubmit busy={false}>I’ve saved them, go to the dashboard</AuthSubmit>
      </form>
    );
  }

  return (
    <AuthLayout>
      <Seo title="Join the team" description="Accept your invite to the Gadgets Bidding team." path="/invite" noindex />
      {body}
    </AuthLayout>
  );
}
