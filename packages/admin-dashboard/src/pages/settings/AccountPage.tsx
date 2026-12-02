import { useCallback, useEffect, useId, useState } from 'react';
import { KeyRound, MonitorSmartphone, ShieldCheck, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { TEAM_PASSWORD_MIN, teamPasswordProblem } from '@gadget-bidding/shared';
import { teamApi, type MyAccount } from '@/api';
import { SectionCard } from '@/components/attention';
import { TablePager, usePageOf } from '@/components/TablePager';
import { Seo } from '@/components/Seo';
import { Note, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, RowsSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAccess } from '@/lib/access';
import { cn } from '@/lib/utils';
import { EmptyRows, LoadingStatus, errorText, monthYear, rowRed, td, th } from '@/pages/people/shared';
import {
  AuthenticatorDialog,
  BackupCodesDialog,
  PasswordHints,
  RiskDialog,
  RoleChip,
  fullDate,
  seenAt,
  useConfirmItsYou,
} from './shared';

/** "0803 ••• 2290" */
const maskPhone = (phone: string) => {
  const local = phone.startsWith('+234') ? `0${phone.slice(4)}` : phone;
  return local.length < 8 ? '•••' : `${local.slice(0, 4)} ••• ${local.slice(-4)}`;
};

const KIND: Record<string, string> = { computer: 'Computer', phone: 'Phone', tablet: 'Tablet' };

const METHOD: Record<string, string> = { totp: 'Authenticator app', email: 'Emailed code', sms: 'Text message' };

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b border-line px-6 py-3.5 last:border-0 sm:flex-row sm:items-center sm:gap-6">
      <dt className="text-[14px] text-slate sm:w-44">{k}</dt>
      <dd className="min-w-0 flex-1 text-[15px] font-medium text-ink sm:text-right">{children}</dd>
    </div>
  );
}

/** Settings › My account: profile, password, 2-step sign-in and where you're signed in. */
export function AccountPage() {
  const { refresh } = useAccess();
  const [me, setMe] = useState<MyAccount | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [dialog, setDialog] = useState<'app' | 'move' | 'codes' | 'others' | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  // 2-step changes need the password and the current code first ("Confirm it's you").
  const { confirm, dialog: confirmDialog } = useConfirmItsYou();
  const [reauthToken, setReauthToken] = useState<string | null>(null);
  const [firstCodes, setFirstCodes] = useState<string[] | null>(null);

  const openTwoStep = async (which: 'app' | 'move' | 'codes') => {
    const token = await confirm(
      which === 'codes' ? 'to make new backup codes' : which === 'move' ? 'to move 2-step sign-in to a new phone' : 'to set up an authenticator app'
    );
    if (!token) return;
    setReauthToken(token);
    setFirstCodes(null);
    setDialog(which);
  };

  const load = useCallback(() => {
    setFailure(null);
    teamApi
      .me()
      .then(r => setMe(r.data))
      .catch(setFailure);
  }, []);
  useEffect(load, [load]);
  const devices = usePageOf(me?.sessions, 10);

  if (!me && failure) return <PageLoadError area="TEAM" title="We couldn’t load your account" error={failure} onRetry={load} />;

  const end = async (id: string) => {
    setEnding(id);
    try {
      await teamApi.endMySession(id);
      toast.success('That device is signed out');
      load();
    } catch (e) {
      toast.error('That didn’t go through', { description: errorText(e) });
    } finally {
      setEnding(null);
    }
  };

  const twoStep = me?.two_factor;
  const others = me ? me.sessions.filter(s => !s.current).length : 0;
  const joined = me
    ? [me.joined_at ? monthYear(me.joined_at) : null, me.first_account ? 'first account' : me.invited_by ? `invited by ${me.invited_by.split(' ')[0]}` : null]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Settings · My account" description="Your profile, password, 2-step sign-in and devices." path="/settings/account" noindex />
      <h1 className="sr-only">My account</h1>
      {!me ? <LoadingStatus /> : null}

      <SectionCard
        icon={<UserRound className="size-5 text-blue-brand" aria-hidden />}
        title="Profile"
        description="How the team sees you. A Super admin sets your role."
        right={me ? <RoleChip role={me.role} /> : null}
      >
        {me ? (
          <dl>
            <Row k="Name">{me.name}</Row>
            <Row k="Work email">{me.email ?? '—'}</Row>
            <Row k="Phone">{maskPhone(me.phone)}</Row>
            <Row k="Role">{me.role?.name ?? 'No role'}</Row>
            <Row k="Joined">{joined || '—'}</Row>
          </dl>
        ) : (
          <RowsSkeleton rows={4} />
        )}
      </SectionCard>

      <PasswordCard onChanged={load} />

      <SectionCard
        icon={<ShieldCheck className="size-5 text-blue-brand" aria-hidden />}
        title="2-step sign-in"
        description="Required for everyone on the team."
      >
        {!twoStep ? (
          <RowsSkeleton rows={3} />
        ) : (
          <>
            {!twoStep.enabled ? (
              <div className="px-6 pt-4">
                <Note tone="warn" title="2-step sign-in is off">
                  Money pages stay closed until you turn it on. Set up an authenticator app; it takes a minute.
                </Note>
              </div>
            ) : twoStep.method !== 'totp' ? (
              <div className="px-6 pt-4">
                <Note tone="info" title="Switch to an authenticator app">
                  Codes from an app work without signal and can’t be read off your email. You can make backup codes once it’s set up.
                </Note>
              </div>
            ) : null}
            <dl>
              <Row k="Method">{twoStep.method ? METHOD[twoStep.method] ?? twoStep.method : 'Not set up'}</Row>
              <Row k="Added">{twoStep.enabled ? fullDate(twoStep.enabled_at) : '—'}</Row>
              <Row k="Backup codes">
                {twoStep.backup_codes_total ? `${twoStep.backup_codes_left} of ${twoStep.backup_codes_total} left` : 'None yet'}
              </Row>
            </dl>
            <div className="flex flex-wrap gap-2 border-t border-line px-6 py-4">
              {twoStep.method === 'totp' ? (
                <>
                  <Button variant="outline" className={secondary} onClick={() => openTwoStep('codes')}>
                    Make new backup codes
                  </Button>
                  <Button variant="outline" className={secondary} onClick={() => openTwoStep('move')}>
                    Move to a new phone
                  </Button>
                </>
              ) : (
                <Button className="h-10 rounded-[10px] px-4 text-[14px]" onClick={() => openTwoStep('app')}>
                  Set up an authenticator app
                </Button>
              )}
            </div>
          </>
        )}
      </SectionCard>

      <SectionCard
        icon={<MonitorSmartphone className="size-5 text-blue-brand" aria-hidden />}
        title="Where you’re signed in"
        description="Don’t recognise one? Sign it out and change your password."
        right={
          <Button variant="outline" className={cn(secondary, 'h-9 px-3.5')} disabled={!others} onClick={() => setDialog('others')}>
            Sign out other devices
          </Button>
        }
      >
        {!me ? (
          <RowsSkeleton rows={3} />
        ) : !me.sessions.length ? (
          <EmptyRows>No devices yet.</EmptyRows>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left">
              <thead className="border-b border-line">
                <tr>
                  <th className={cn(th, 'pl-6')}>Device</th>
                  <th className={th}>Where</th>
                  <th className={th}>Last seen</th>
                  <th className={cn(th, 'pr-6 text-right')}>
                    <span className="sr-only">Sign out</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {devices.rows!.map(s => (
                  <tr key={s.id} className="border-b border-line last:border-0">
                    <td className={cn(td, 'pl-6')}>
                      <div className="text-[14px] font-medium text-ink">{s.device}</div>
                      <div className="text-[13px] text-slate">{s.current ? 'This device' : KIND[s.kind ?? ''] ?? 'Device'}</div>
                    </td>
                    <td className={cn(td, 'font-mono text-[13px] text-ink')}>{s.ip ?? '—'}</td>
                    <td className={cn(td, 'text-[14px] text-ink')}>{s.current ? 'Now' : seenAt(s.last_seen_at)}</td>
                    <td className={cn(td, 'pr-6 text-right')}>
                      {s.current ? (
                        <span className="inline-flex h-9 items-center rounded-[10px] bg-fill px-3.5 text-[14px] text-slate">This device</span>
                      ) : (
                        <Button variant="outline" className={rowRed} disabled={ending === s.id} onClick={() => end(s.id)}>
                          {ending === s.id ? 'Signing out…' : 'Sign out'}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <TablePager pager={devices} />
      </SectionCard>

      <AuthenticatorDialog
        open={dialog === 'app' || dialog === 'move'}
        moving={dialog === 'move'}
        reauthToken={reauthToken}
        onClose={() => setDialog(null)}
        onDone={codes => {
          // First set-up: the first backup codes came with the confirm; show them once.
          const first = dialog === 'app' && !!codes?.length;
          setFirstCodes(first ? codes! : null);
          setDialog(first ? 'codes' : null);
          load();
          refresh().catch(() => {});
        }}
      />
      <BackupCodesDialog
        open={dialog === 'codes'}
        codes={firstCodes}
        reauthToken={firstCodes ? null : reauthToken}
        onClose={() => setDialog(null)}
        onMade={load}
      />
      {confirmDialog}
      <RiskDialog
        open={dialog === 'others'}
        title="Sign out your other devices?"
        body={`${others} ${others === 1 ? 'device is' : 'devices are'} signed out at their next click. You stay signed in here.`}
        confirmLabel="Sign out other devices"
        busyLabel="Signing out…"
        onCancel={() => setDialog(null)}
        onConfirm={async () => {
          const r = await teamApi.signOutOthers();
          setDialog(null);
          toast.success('Other devices signed out', { description: `${r.data.signed_out} ${r.data.signed_out === 1 ? 'device' : 'devices'}.` });
          load();
        }}
      />
    </div>
  );
}

function PasswordCard({ onChanged }: { onChanged: () => void }) {
  const ids = useId();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = !!current && !teamPasswordProblem(next) && next === again;

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const r = await teamApi.changePassword(current, next);
      setCurrent('');
      setNext('');
      setAgain('');
      toast.success('Password updated', {
        description: r.data.signed_out
          ? `${r.data.signed_out} other ${r.data.signed_out === 1 ? 'device was' : 'devices were'} signed out.`
          : 'You stay signed in here.',
      });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const field = (id: string, label: string, value: string, set: (v: string) => void, auto: string) => (
    <div className="min-w-0">
      <Label htmlFor={`${ids}-${id}`} className="text-[14px] font-medium text-ink">
        {label}
      </Label>
      <Input
        id={`${ids}-${id}`}
        type="password"
        autoComplete={auto}
        value={value}
        onChange={e => {
          set(e.target.value);
          setError('');
        }}
        className="mt-2 h-11 rounded-[12px] border-line bg-white"
      />
    </div>
  );

  return (
    <SectionCard
      icon={<KeyRound className="size-5 text-blue-brand" aria-hidden />}
      title="Password"
      description={`At least ${TEAM_PASSWORD_MIN} characters. Changing it signs you out everywhere else.`}
    >
      <form
        className="flex flex-col gap-4 px-6 py-5"
        onSubmit={e => {
          e.preventDefault();
          save();
        }}
      >
        <div className="grid gap-4 md:grid-cols-3">
          {field('current', 'Current password', current, setCurrent, 'current-password')}
          {field('new', 'New password', next, setNext, 'new-password')}
          {field('again', 'Type it again', again, setAgain, 'new-password')}
        </div>
        <PasswordHints password={next} again={again} />
        {error ? (
          <p role="alert" className="text-[13px] text-[#D9536A]">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" variant="outline" className={secondary} disabled={!ready || busy}>
            {busy ? 'Updating…' : 'Update password'}
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}
