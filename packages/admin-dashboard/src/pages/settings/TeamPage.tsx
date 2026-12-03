import { useCallback, useEffect, useId, useMemo, useState, type MouseEvent } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Search, Users } from 'lucide-react';
import { toast } from 'sonner';
import { teamApi, type TeamInvite, type TeamOverview } from '@/api';
import { SectionCard } from '@/components/attention';
import { TablePager, usePageOf } from '@/components/TablePager';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, RowsSkeleton, StatCardSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAccess } from '@/lib/access';
import { cn } from '@/lib/utils';
import {
  EmptyRows,
  LoadingStatus,
  PersonCell,
  StatCard,
  dayLabel,
  errorText,
  num,
  primary,
  rowRed,
  rowSecondary,
  td,
  th,
} from '@/pages/people/shared';
import { RiskDialog, RoleChip, TwoStepChip, lastSeen } from './shared';

type Tab = 'active' | 'invited' | 'suspended';
const PAGE_SIZE = 20;
const TABS: { key: Tab; label: string }[] = [
  { key: 'active', label: 'Active' },
  { key: 'invited', label: 'Invited' },
  { key: 'suspended', label: 'Suspended' },
];

/** Kept between visits so coming back shows the team at once while it refreshes. */
let cache: TeamOverview | null = null;

const matches = (q: string, ...fields: (string | null | undefined)[]) =>
  !q || fields.some(f => f?.toLowerCase().includes(q.toLowerCase()));

/** "Expires in 2 days", "Expires today", "Expired Nov 24". */
const expiryText = (i: TeamInvite, now = Date.now()) => {
  const ms = new Date(i.expires_at).getTime() - now;
  if (ms <= 0) return `Expired ${dayLabel(i.expires_at).replace(/, \d{4}$/, '')}`;
  const h = Math.ceil(ms / 3_600_000);
  return h <= 24 ? `Expires in ${h} hour${h === 1 ? '' : 's'}` : `Expires in ${Math.ceil(h / 24)} days`;
};

const rowClick = (go: () => void) => (e: MouseEvent<HTMLTableRowElement>) => {
  if ((e.target as HTMLElement).closest('a,button,input,label')) return;
  go();
};

/**
 * Settings › Team: who can sign in to the backoffice. Stat cards, Active / Invited / Suspended,
 * then the table. Open a person for their role, activity and sign-ins.
 */
export function TeamPage() {
  const navigate = useNavigate();
  const searchId = useId();
  const { can } = useAccess();
  const canManage = can('team', 'manage');
  const [params, setParams] = useSearchParams();
  const tab: Tab = (['invited', 'suspended'] as Tab[]).includes(params.get('tab') as Tab) ? (params.get('tab') as Tab) : 'active';
  const [data, setData] = useState<TeamOverview | null>(cache);
  const [failure, setFailure] = useState<unknown>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<TeamInvite | null>(null);

  const load = useCallback(() => {
    teamApi
      .overview()
      .then(r => {
        cache = r.data;
        setData(r.data);
        setFailure(null);
      })
      .catch(setFailure);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => {
    if (!data) return null;
    const q = query.trim();
    return {
      active: data.members.filter(m => matches(q, m.name, m.email, m.role?.name)),
      invited: data.invites.filter(i => matches(q, i.name, i.email, i.role.name)),
      suspended: data.suspended.filter(m => matches(q, m.name, m.email, m.role?.name)),
    };
  }, [data, query]);
  const pager = usePageOf<unknown>(rows ? rows[tab] : null, PAGE_SIZE, `${tab}|${query.trim()}`);
  const onPage = <T,>(list: T[]) => list.slice((pager.page - 1) * pager.limit, pager.page * pager.limit);

  if (!data && failure) {
    return (
      <div className="pb-16 pt-1">
        <PageLoadError area="TEAM" title="We couldn’t load the team" error={failure} onRetry={load} />
      </div>
    );
  }

  const resend = async (i: TeamInvite) => {
    setBusy(i.id);
    try {
      const r = await teamApi.resendInvite(i.id);
      if (r.data.email_sent) toast.success(`Invite sent again to ${i.email}`, { description: 'The new link works for 72 hours. The old one stopped working.' });
      else toast.warning('Invite renewed, but the email didn’t send', { description: 'Check the email settings on the server, then send it again.' });
      load();
    } catch (e) {
      toast.error('That didn’t go through', { description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const s = data?.stats;
  const counts = { active: s?.members ?? null, invited: s?.invites_waiting ?? null, suspended: s?.suspended ?? null };

  const table = () => {
    if (!rows) return <RowsSkeleton rows={5} />;
    const list = rows[tab];
    if (!list.length) {
      if (query.trim()) {
        return (
          <EmptyRows
            action={
              <Button variant="outline" className={secondary} onClick={() => setQuery('')}>
                Clear the search
              </Button>
            }
          >
            Nobody here matches “{query.trim()}”.
          </EmptyRows>
        );
      }
      return (
        <EmptyRows>
          {tab === 'active'
            ? 'Nobody on the team yet.'
            : tab === 'invited'
              ? 'No invites waiting. People you invite show up here until they accept.'
              : 'Nobody on the team is suspended.'}
        </EmptyRows>
      );
    }
    if (tab === 'invited') {
      return (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left">
            <thead className="border-b border-line">
              <tr>
                <th className={cn(th, 'pl-6')}>Name</th>
                <th className={th}>Role</th>
                <th className={th}>Sent</th>
                <th className={th}>Link</th>
                <th className={cn(th, 'pr-6 text-right')}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {onPage(rows.invited).map(i => (
                <tr key={i.id} className="border-b border-line last:border-0">
                  <td className={cn(td, 'pl-6')}>
                    <PersonCell id={i.id} name={i.name} email={i.email} />
                  </td>
                  <td className={td}>
                    <RoleChip role={i.role} />
                  </td>
                  <td className={cn(td, 'text-[14px] text-ink')}>
                    {dayLabel(i.sent_at)}
                    {i.invited_by ? <div className="text-[13px] text-slate">by {i.invited_by}</div> : null}
                  </td>
                  <td className={td}>
                    <span
                      className={cn(
                        'inline-flex h-[30px] items-center rounded-[9px] px-2.5 text-[13px] font-medium',
                        i.state === 'expired' ? 'bg-[#FDF0F2] text-[#D9536A]' : 'bg-blue-tint text-blue-press'
                      )}
                    >
                      {expiryText(i)}
                    </span>
                  </td>
                  <td className={cn(td, 'pr-6')}>
                    {canManage ? (
                      <div className="flex justify-end gap-2">
                        <Button variant="outline" className={rowSecondary} disabled={busy === i.id} onClick={() => resend(i)}>
                          {busy === i.id ? 'Sending…' : 'Send again'}
                        </Button>
                        <Button variant="outline" className={rowRed} disabled={busy === i.id} onClick={() => setCancelling(i)}>
                          Cancel invite
                        </Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    const suspended = tab === 'suspended';
    const list2 = suspended ? rows.suspended : rows.active;
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left">
          <thead className="border-b border-line">
            <tr>
              <th className={cn(th, 'pl-6')}>Name</th>
              <th className={th}>Role</th>
              {suspended ? <th className={th}>Suspended</th> : <th className={th}>2-step</th>}
              {suspended ? <th className={th}>Why</th> : <th className={th}>Last active</th>}
              <th className={cn(th, 'pr-6 text-right')}>
                <span className="sr-only">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {onPage(list2).map(m => (
              <tr
                key={m.id}
                onClick={rowClick(() => navigate(`/settings/team/${m.id}`))}
                className="cursor-pointer border-b border-line transition-colors duration-150 last:border-0 hover:bg-fill/60"
              >
                <td className={cn(td, 'pl-6')}>
                  <PersonCell id={m.id} name={m.name} email={m.email} />
                </td>
                <td className={td}>
                  <RoleChip role={m.role} />
                </td>
                {suspended ? (
                  <>
                    <td className={cn(td, 'text-[14px] text-ink')}>{dayLabel((m as TeamOverview['suspended'][number]).suspended_at)}</td>
                    <td className={cn(td, 'max-w-[280px] truncate text-[14px] text-slate')}>
                      {(m as TeamOverview['suspended'][number]).reason ?? '—'}
                    </td>
                  </>
                ) : (
                  <>
                    <td className={td}>
                      <TwoStepChip on={m.two_factor} />
                    </td>
                    <td className={cn(td, 'text-[14px] text-ink')}>{lastSeen(m.last_active_at)}</td>
                  </>
                )}
                <td className={cn(td, 'pr-6 text-right')}>
                  <Link
                    to={`/settings/team/${m.id}`}
                    aria-label={`Open ${m.name}`}
                    className="inline-flex h-9 items-center rounded-[10px] border border-line bg-white px-3.5 text-[14px] font-medium text-ink transition-colors duration-150 hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
                  >
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Settings · Team" description="Everyone who can sign in to the backoffice." path="/settings/team" noindex />
      <h1 className="sr-only">Team</h1>
      {!data ? <LoadingStatus /> : null}

      {s ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            icon="idcard"
            label="Team members"
            value={num(s.members)}
            caption={s.active_today ? `${num(s.active_today)} active today` : 'Nobody active yet today'}
          />
          <StatCard
            icon="bell"
            label="Invites waiting"
            value={num(s.invites_waiting)}
            caption={
              s.invites_expired
                ? `${num(s.invites_expired)} ${s.invites_expired === 1 ? 'has' : 'have'} expired`
                : s.invites_waiting
                  ? 'Links work for 72 hours'
                  : 'Nobody waiting to join'
            }
          />
          <StatCard
            icon="shield"
            label="Without 2-step"
            value={num(s.without_two_step)}
            caption={s.without_two_step ? 'Can’t open money pages yet' : 'Everyone has it on'}
          />
          <StatCard icon="phonecheck" label="Suspended" value={num(s.suspended)} caption={s.suspended ? 'Can’t sign in' : 'Nobody suspended'} />
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      )}

      <TabBar
        label="Team"
        active={tab}
        items={TABS.map(t => ({ key: t.key, label: t.label, count: counts[t.key], to: t.key === 'active' ? '/settings/team' : `/settings/team?tab=${t.key}` }))}
      />

      <SectionCard
        icon={<Users className="size-5 text-blue-brand" aria-hidden />}
        title="Team"
        description="Everyone who can sign in to the backoffice. Each person has one role."
        right={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="relative w-full sm:w-[240px]">
              <Label htmlFor={searchId} className="sr-only">
                Search the team
              </Label>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-hint" aria-hidden />
              <Input
                id={searchId}
                type="search"
                value={query}
                maxLength={100}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search name or email"
                className="h-10 rounded-[12px] border-line bg-fill pl-9 text-[14px] placeholder:text-faint"
              />
            </div>
            {canManage ? (
              <Button asChild className={primary}>
                <Link to="/settings/invite">Invite people</Link>
              </Button>
            ) : null}
          </div>
        }
      >
        {failure && data ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-line bg-[#FDF0F2] px-6 py-3">
            <p className="min-w-0 flex-1 text-[14px] text-ink">
              We couldn’t refresh the team. <span className="text-slate">{errorText(failure)}</span>
            </p>
            <Button variant="outline" className={rowSecondary} onClick={load}>
              Try again
            </Button>
          </div>
        ) : null}
        {table()}
        <TablePager pager={pager} />
      </SectionCard>

      <RiskDialog
        open={!!cancelling}
        title={`Cancel the invite for ${cancelling?.name ?? ''}?`}
        body={`The link in their email stops working. You can invite ${cancelling?.email ?? 'them'} again later.`}
        confirmLabel="Cancel invite"
        cancelLabel="Keep it"
        busyLabel="Cancelling…"
        onCancel={() => setCancelling(null)}
        onConfirm={async () => {
          await teamApi.cancelInvite(cancelling!.id);
          toast.success(`Invite for ${cancelling!.name} cancelled`);
          setCancelling(null);
          load();
        }}
      />
    </div>
  );
}
