import { useCallback, useEffect, useId, useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Activity, KeyRound, ListChecks, MonitorSmartphone, Users } from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  teamApi,
  type MemberDetail,
  type RoleTint,
  type TeamRole,
  type TeamSession,
} from '@/api';
import { SectionCard } from '@/components/attention';
import { TablePager, usePageOf, usePagedRows } from '@/components/TablePager';
import { Seo } from '@/components/Seo';
import { Note, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, RowsSkeleton, usePageCrumb, usePageStatus } from '@/components/states';
import { Button } from '@/components/ui/button';
import { useAccess } from '@/lib/access';
import { TINTS } from '@/lib/nav';
import { cn } from '@/lib/utils';
import {
  DetailSkeleton,
  EmptyRows,
  Fact,
  PagedRowsState,
  PersonHeader,
  RowsError,
  errorText,
  monthYear,
  num,
  primary,
  rowRed,
  td,
  th,
} from '@/pages/people/shared';
import { NotFoundPage } from '@/pages/NotFoundPage';
import { PermissionList, RiskDialog, RoleChip, RolePicker, TwoStepChip, lastSeen, seenAt, useConfirmItsYou } from './shared';

type Tab = 'access' | 'activity' | 'sign-ins';
type Action = 'suspend' | 'reactivate' | 'remove' | 'sign-out' | 'reset-two-step';

function NotFound() {
  usePageStatus('Not found');
  return <NotFoundPage />;
}

/** Settings › Team › Ngozi Eze: who they are, their role, what they did and where they're signed in. */
export function MemberPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const ids = useId();
  const { me, can } = useAccess();
  const [member, setMember] = useState<MemberDetail | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [tab, setTab] = useState<Tab>('access');
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm, dialog: confirmDialog } = useConfirmItsYou();

  usePageCrumb(member?.name ?? null);

  const load = useCallback(() => {
    setFailure(null);
    teamApi
      .member(id)
      .then(r => setMember(r.data))
      .catch(setFailure);
  }, [id]);
  useEffect(load, [load]);

  if (failure instanceof ApiError && failure.status === 404) return <NotFound />;
  if (!member && failure) {
    return <PageLoadError area="TEAM" title="We couldn’t load this team member" error={failure} onRetry={load} />;
  }
  if (!member) return <DetailSkeleton />;

  const self = me?.id === member.id;
  const manage = can('team', 'manage') && !self && !(member.role?.is_super && !me?.role?.is_super);
  const suspended = member.status === 'suspended';
  const tint = TINTS[(member.role?.tint as RoleTint) ?? 'blue'] ?? TINTS.blue;
  const first = member.name.split(' ')[0];

  const sub = [
    member.email,
    member.joined_at ? `joined ${monthYear(member.joined_at)}` : null,
    member.invited_by ? `invited by ${member.invited_by.split(' ')[0]}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const run = async (fn: () => Promise<unknown>, done: string, description?: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(done, description ? { description } : undefined);
      load();
    } catch (e) {
      toast.error('That didn’t go through', { description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const actions = manage ? (
    <>
      <Button variant="outline" className={cn(secondary, 'h-9 px-3.5')} disabled={busy || !member.sessions} onClick={() => setAction('sign-out')}>
        Sign out everywhere
      </Button>
      <Button
        variant="outline"
        className={cn(secondary, 'h-9 px-3.5')}
        disabled={busy || !member.two_factor}
        title={member.two_factor ? undefined : '2-step sign-in is already off'}
        onClick={() => setAction('reset-two-step')}
      >
        Reset 2-step
      </Button>
      {suspended ? (
        <Button variant="outline" className={cn(secondary, 'h-9 px-3.5')} disabled={busy} onClick={() => setAction('reactivate')}>
          Reactivate
        </Button>
      ) : (
        <Button variant="outline" className={rowRed} disabled={busy} onClick={() => setAction('suspend')}>
          Suspend
        </Button>
      )}
      <Button variant="outline" className={rowRed} disabled={busy} onClick={() => setAction('remove')}>
        Remove
      </Button>
    </>
  ) : null;

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title={`Team · ${member.name}`} description="A team member's role, activity and sign-ins." path={`/settings/team/${id}`} noindex />
      <PersonHeader
        chips={
          <>
            <span
              className={cn(
                'inline-flex h-[30px] items-center rounded-[9px] px-2.5 text-[13px] font-medium',
                suspended ? 'bg-[#FDF0F2] text-[#D9536A]' : 'bg-[#EEF9F2] text-[#2E9E5E]'
              )}
            >
              {suspended ? 'Suspended' : 'Active'}
            </span>
            <RoleChip role={member.role} />
            <TwoStepChip on={member.two_factor} long />
          </>
        }
        actions={actions}
        tile={
          <span aria-hidden className="grid size-20 shrink-0 place-items-center rounded-[18px]" style={{ backgroundColor: tint.bg }}>
            <Users className="size-8" style={{ color: tint.fg }} strokeWidth={1.8} />
          </span>
        }
        name={member.name}
        sub={sub}
        note={
          self ? (
            <Note tone="info" title="This is you">
              Change your password, 2-step sign-in and devices in{' '}
              <Link to="/settings/account" className="font-medium text-blue-press hover:underline">
                My account
              </Link>
              . Someone else on the team changes your role.
            </Note>
          ) : suspended ? (
            <Note tone="danger" title={`Suspended${member.suspended_at ? ` ${seenAt(member.suspended_at)}` : ''}`}>
              {member.suspend_reason ? `“${member.suspend_reason}” They see this when they try to sign in.` : 'They can’t sign in.'}
            </Note>
          ) : !member.two_factor ? (
            <Note tone="warn" title="2-step sign-in isn’t set up">
              {first} can’t open money pages until they turn it on in Settings › My account.
            </Note>
          ) : undefined
        }
        facts={
          <>
            <Fact k="Role">{member.role?.name ?? 'No role'}</Fact>
            <Fact k="Last active">{lastSeen(member.last_active_at)}</Fact>
            <Fact k="Changes made">
              {num(member.changes_this_month)} <span className="ml-1.5 text-[14px] font-normal text-slate">this month</span>
            </Fact>
            <Fact k="Sign-ins">
              {num(member.sessions)} <span className="ml-1.5 text-[14px] font-normal text-slate">{member.sessions === 1 ? 'device' : 'devices'}</span>
            </Fact>
            <Fact k="2-step">
              <TwoStepChip on={member.two_factor} />
            </Fact>
          </>
        }
      />

      <TabBar
        label={`${member.name}`}
        idBase={ids}
        active={tab}
        onSelect={setTab}
        items={[
          { key: 'access', label: 'Access' },
          { key: 'activity', label: 'Activity' },
          { key: 'sign-ins', label: 'Sign-ins', count: member.sessions },
        ]}
      />

      <div role="tabpanel" id={`${ids}-panel-${tab}`} aria-labelledby={`${ids}-tab-${tab}`}>
        {tab === 'access' ? (
          <AccessTab member={member} canChange={manage} onChanged={setMember} />
        ) : tab === 'activity' ? (
          <ActivityTab id={member.id} />
        ) : (
          <SignInsTab id={member.id} canEnd={manage} onChanged={load} />
        )}
      </div>

      <RiskDialog
        open={action === 'suspend'}
        title={`Suspend ${member.name}?`}
        body="They’re signed out straight away and can’t sign in until someone reactivates them. They see your reason when they try, and it goes in the audit log."
        reason={{ label: 'Reason they’ll see', placeholder: 'e.g. Unusual sign-in from a new device. Call the ops lead to confirm it was you.' }}
        confirmLabel="Suspend"
        busyLabel="Suspending…"
        onCancel={() => setAction(null)}
        onConfirm={async reason => {
          const r = await teamApi.suspend(member.id, reason);
          setMember(r.data);
          setAction(null);
          toast.success(`${member.name} is suspended`, { description: 'They’ve been signed out everywhere.' });
        }}
      />
      <RiskDialog
        open={action === 'remove'}
        title={`Remove ${member.name} from the team?`}
        body="They’re signed out and can’t sign in again. What they did stays in the audit log. To bring them back, invite the same email again."
        confirmLabel="Remove from team"
        busyLabel="Removing…"
        onCancel={() => setAction(null)}
        onConfirm={async () => {
          await teamApi.remove(member.id);
          setAction(null);
          toast.success(`${member.name} is off the team`);
          navigate('/settings/team');
        }}
      />
      <RiskDialog
        open={action === 'sign-out'}
        title={`Sign ${member.name} out everywhere?`}
        body={`All ${member.sessions} of their devices are signed out at their next click. Their account stays active and they can sign in again.`}
        confirmLabel="Sign out everywhere"
        busyLabel="Signing out…"
        onCancel={() => setAction(null)}
        onConfirm={async () => {
          const r = await teamApi.signOutEverywhere(member.id);
          setAction(null);
          toast.success(`${member.name} is signed out`, { description: `${num(r.data.signed_out)} ${r.data.signed_out === 1 ? 'device' : 'devices'}.` });
          load();
        }}
      />
      <RiskDialog
        open={action === 'reset-two-step'}
        title={`Reset ${first}’s 2-step sign-in?`}
        body="Use this when they’ve lost their phone. Their authenticator app and backup codes stop working and they’re signed out. They set 2-step up again after signing in; money pages stay closed until they do."
        confirmLabel="Reset 2-step"
        busyLabel="Resetting…"
        onCancel={() => setAction(null)}
        onConfirm={async () => {
          setAction(null);
          // The admin doing it confirms it's them (password and their 2-step code) first.
          const token = await confirm(`to reset ${first}’s 2-step sign-in`);
          if (!token) return;
          try {
            const r = await teamApi.resetTwoStep(member.id, token);
            setMember(r.data);
            toast.success(`${first}’s 2-step sign-in is reset`, { description: 'They set it up again next time they sign in.' });
          } catch (e) {
            toast.error('That didn’t go through', { description: errorText(e) });
          }
        }}
      />
      {action === 'reactivate' ? (
        <RiskDialog
          open
          title={`Reactivate ${member.name}?`}
          body={`They can sign in again as ${member.role?.name ?? 'a team member'}.`}
          confirmLabel="Reactivate"
          busyLabel="Reactivating…"
          onCancel={() => setAction(null)}
          onConfirm={async () => {
            setAction(null);
            await run(() => teamApi.reactivate(member.id), `${member.name} can sign in again`);
          }}
        />
      ) : null}
      {confirmDialog}
    </div>
  );
}

/* ---------------- Access ---------------- */

let rolesCache: TeamRole[] | null = null;

function AccessTab({
  member,
  canChange,
  onChanged,
}: {
  member: MemberDetail;
  canChange: boolean;
  onChanged: (m: MemberDetail) => void;
}) {
  const { me } = useAccess();
  const [roles, setRoles] = useState<TeamRole[] | null>(rolesCache);
  const [pick, setPick] = useState<string | null>(member.role?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    teamApi
      .roles()
      .then(r => {
        rolesCache = r.data;
        setRoles(r.data);
      })
      .catch(() => {});
  }, []);
  useEffect(() => setPick(member.role?.id ?? null), [member.role?.id]);

  const picked = roles?.find(r => r.id === pick) ?? null;
  const shown = picked ?? member.role;

  const change = async () => {
    if (!pick || pick === member.role?.id) return;
    setBusy(true);
    setError('');
    try {
      const r = await teamApi.changeRole(member.id, pick);
      onChanged(r.data);
      toast.success(`${member.name} is now ${r.data.role?.name}`, { description: 'It takes effect at their next click.' });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <SectionCard
        icon={<KeyRound className="size-5 text-blue-brand" aria-hidden />}
        title="Role"
        description="One role per person. Changing it takes effect at their next click."
        className="self-start"
      >
        <div className="flex flex-col gap-4 px-6 py-5">
          {roles ? (
            <RolePicker
              legend={canChange ? 'Pick a role' : 'Their role'}
              roles={canChange ? roles : roles.filter(r => r.id === member.role?.id)}
              value={pick}
              onChange={setPick}
              disabled={r =>
                !canChange ? null : r.is_super && !me?.role?.is_super ? 'Only a Super admin can make someone a Super admin.' : null
              }
            />
          ) : (
            <RowsSkeleton rows={3} />
          )}
          {error ? (
            <p role="alert" className="text-[13px] text-[#D9536A]">
              {error}
            </p>
          ) : null}
          {canChange ? (
            <div className="flex items-center justify-end gap-3 border-t border-line pt-4">
              {pick && pick !== member.role?.id ? (
                <span className="text-[13px] text-slate">
                  From {member.role?.name ?? 'no role'} to {picked?.name}
                </span>
              ) : null}
              <Button className={primary} disabled={busy || !pick || pick === member.role?.id} onClick={change}>
                {busy ? 'Changing…' : 'Change role'}
              </Button>
            </div>
          ) : null}
        </div>
      </SectionCard>

      <SectionCard
        icon={<ListChecks className="size-5 text-blue-brand" aria-hidden />}
        title="What they can do"
        description={shown ? `From the ${shown.name} role${picked && picked.id !== member.role?.id ? ' (if you change it)' : ''}` : 'No role yet'}
        className="self-start"
      >
        {shown ? <PermissionList role={shown} /> : <EmptyRows>Without a role they can only see the overview.</EmptyRows>}
      </SectionCard>
    </div>
  );
}

/* ---------------- Activity ---------------- */

function ActivityTab({ id }: { id: string }) {
  const state = usePagedRows(page => teamApi.activity(id, page), id);
  return (
    <SectionCard
      icon={<Activity className="size-5 text-blue-brand" aria-hidden />}
      title="Activity"
      description="What they changed, newest first. Everything is also in Audit logs."
      right={
        <Link
          to="/audit"
          className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
        >
          Open audit logs
        </Link>
      }
    >
      <PagedRowsState state={state} what="their activity" empty="Nothing yet. Changes they make show up here.">
        {rows => (
          <ul>
            {rows.map(r => (
              <li key={r.id} className="flex items-start gap-4 border-b border-line px-6 py-3.5 last:border-0">
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] text-ink">
                    {r.area ? <span className="font-medium">{r.area} · </span> : null}
                    {r.text}
                  </p>
                  {r.detail ? <p className="mt-0.5 truncate font-mono text-[12px] text-slate">{r.detail}</p> : null}
                </div>
                <span className="shrink-0 text-[13px] text-slate tabular-nums">{seenAt(r.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </PagedRowsState>
    </SectionCard>
  );
}

/* ---------------- Sign-ins ---------------- */

function SignInsTab({ id, canEnd, onChanged }: { id: string; canEnd: boolean; onChanged: () => void }) {
  const [sessions, setSessions] = useState<TeamSession[] | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => {
    setFailure(null);
    teamApi
      .sessions(id)
      .then(r => setSessions(r.data.sessions))
      .catch(setFailure);
  }, [id]);
  useEffect(load, [load]);
  const shown = usePageOf(sessions, 10);
  const history = usePagedRows(page => teamApi.signInHistory(id, page), id);

  const end = async (sid: string) => {
    setBusy(sid);
    try {
      await teamApi.endSession(id, sid);
      toast.success('That device is signed out');
      load();
      onChanged();
    } catch (e) {
      toast.error('That didn’t go through', { description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionCard
        icon={<MonitorSmartphone className="size-5 text-blue-brand" aria-hidden />}
        title="Signed in now"
        description="Each browser or phone they’re signed in on. Where shows the internet address they signed in from."
      >
        {failure ? (
          <RowsError error={failure} what="their sign-ins" onRetry={load} />
        ) : !shown.rows ? (
          <RowsSkeleton rows={3} />
        ) : !shown.rows.length ? (
          <EmptyRows>They aren’t signed in anywhere.</EmptyRows>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left">
                <thead className="border-b border-line">
                  <tr>
                    <th className={cn(th, 'pl-6')}>Device</th>
                    <th className={th}>Where</th>
                    <th className={th}>Signed in</th>
                    <th className={th}>Last seen</th>
                    <th className={cn(th, 'pr-6 text-right')}>
                      <span className="sr-only">Sign out</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.rows.map(s => (
                    <tr key={s.id} className="border-b border-line last:border-0">
                      <td className={cn(td, 'pl-6')}>
                        <div className="text-[14px] font-medium text-ink">{s.device}</div>
                        <div className="text-[13px] text-slate">{s.kind ? s.kind[0].toUpperCase() + s.kind.slice(1) : 'Device'}</div>
                      </td>
                      <td className={cn(td, 'font-mono text-[13px] text-ink')}>{s.ip ?? '—'}</td>
                      <td className={cn(td, 'text-[14px] text-ink')}>{seenAt(s.signed_in_at)}</td>
                      <td className={cn(td, 'text-[14px] text-ink')}>{seenAt(s.last_seen_at)}</td>
                      <td className={cn(td, 'pr-6 text-right')}>
                        {canEnd ? (
                          <Button variant="outline" className={rowRed} disabled={busy === s.id} onClick={() => end(s.id)}>
                            {busy === s.id ? 'Signing out…' : 'Sign out'}
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePager pager={shown} />
          </>
        )}
      </SectionCard>

      {/* Sign-ins are logged from the team-roles change on; older accounts have none, so no empty card. */}
      {history.rows && !history.rows.length ? null : (
        <SectionCard
          icon={<Activity className="size-5 text-blue-brand" aria-hidden />}
          title="Sign-in history"
          description="Every time they signed in, newest first."
        >
          <PagedRowsState state={history} what="their sign-in history" empty="No sign-ins yet.">
            {rows => (
              <ul>
                {rows.map(r => (
                  <li key={r.id} className="flex items-center gap-4 border-b border-line px-6 py-3 last:border-0">
                    <span className="min-w-0 flex-1 text-[14px] text-ink">{r.device}</span>
                    <span className="font-mono text-[13px] text-slate">{r.ip ?? '—'}</span>
                    <span className="w-40 shrink-0 text-right text-[13px] text-slate tabular-nums">{seenAt(r.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </PagedRowsState>
        </SectionCard>
      )}
    </div>
  );
}

