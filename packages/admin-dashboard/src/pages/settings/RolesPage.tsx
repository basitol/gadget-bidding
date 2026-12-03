import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { KeyRound, Plus, ShieldCheck, Users } from 'lucide-react';
import { toast } from 'sonner';
import { ADMIN_AREAS, ROLE_TINTS, accessFor, type AccessLevel, type AdminAreaGroup, type AdminPermissions } from '@gadget-bidding/shared';
import { peopleApi, teamApi, type PendingApproval, type RoleTint, type TeamOverview, type TeamRole } from '@/api';
import { SectionCard } from '@/components/attention';
import { TablePager, usePageOf } from '@/components/TablePager';
import { Seo } from '@/components/Seo';
import { Note, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, RowsSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAccess } from '@/lib/access';
import { TINTS } from '@/lib/nav';
import { cn } from '@/lib/utils';
import {
  EmptyRows,
  LoadingStatus,
  PersonCell,
  RowsError,
  dayLabel,
  errorText,
  num,
  primary,
  rowRed,
  rowSecondary,
  td,
  th,
} from '@/pages/people/shared';
import { LevelSwitch, RiskDialog, RoleChip, RoleDot, TwoStepChip, lastSeen, permissionsEqual, setLevel } from './shared';

type Tab = 'roles' | 'members' | 'approvals';

const GROUPS = Array.from(new Set(ADMIN_AREAS.map(a => a.group))) as AdminAreaGroup[];

let rolesCache: TeamRole[] | null = null;

const memberText = (n: number) => `${num(n)} ${n === 1 ? 'member' : 'members'}`;

/**
 * Settings › Roles & permissions. Roles: pick a role card, set each area to No access, View or
 * Manage, save (applies to everyone with that role, recorded in Audit logs). Members: who has which
 * role. Approvals: changes waiting for a second admin.
 */
export function RolesPage() {
  const [params] = useSearchParams();
  const tab: Tab = (['members', 'approvals'] as Tab[]).includes(params.get('tab') as Tab) ? (params.get('tab') as Tab) : 'roles';
  const { can } = useAccess();
  const [roles, setRoles] = useState<TeamRole[] | null>(rolesCache);
  const [failure, setFailure] = useState<unknown>(null);
  const [team, setTeam] = useState<TeamOverview | null>(null);
  const [approvals, setApprovals] = useState<PendingApproval[] | null>(null);

  const loadRoles = useCallback(() => {
    setFailure(null);
    teamApi
      .roles()
      .then(r => {
        rolesCache = r.data;
        setRoles(r.data);
      })
      .catch(setFailure);
  }, []);
  const loadTeam = useCallback(() => {
    teamApi
      .overview()
      .then(r => setTeam(r.data))
      .catch(() => {});
  }, []);
  const loadApprovals = useCallback(() => {
    if (!can('users')) return;
    teamApi
      .approvals()
      .then(r => setApprovals(r.data))
      .catch(() => {});
  }, [can]);

  useEffect(() => {
    loadRoles();
    loadTeam();
    loadApprovals();
  }, [loadRoles, loadTeam, loadApprovals]);

  if (!roles && failure) {
    return <PageLoadError area="TEAM" title="We couldn’t load the roles" error={failure} onRetry={loadRoles} />;
  }

  const memberCount = team ? team.members.length + team.suspended.length : null;

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Settings · Roles & permissions" description="What each role on the team can see and change." path="/settings/roles" noindex />
      <h1 className="sr-only">Roles & permissions</h1>
      {!roles ? <LoadingStatus /> : null}

      <TabBar
        label="Roles & permissions"
        active={tab}
        items={[
          { key: 'roles', label: 'Roles', count: roles?.length ?? null, to: '/settings/roles' },
          { key: 'members', label: 'Members', count: memberCount, to: '/settings/roles?tab=members' },
          ...(can('users')
            ? [{ key: 'approvals' as Tab, label: 'Approvals', count: approvals?.length || null, to: '/settings/roles?tab=approvals' }]
            : []),
        ]}
      />

      {tab === 'roles' ? (
        <RolesTab
          roles={roles}
          onSaved={saved => {
            setRoles(rs => {
              const next = rs ? (rs.some(r => r.id === saved.id) ? rs.map(r => (r.id === saved.id ? { ...r, ...saved } : r)) : [...rs, saved]) : [saved];
              rolesCache = next;
              return next;
            });
          }}
          onDeleted={id =>
            setRoles(rs => {
              const next = rs?.filter(r => r.id !== id) ?? null;
              rolesCache = next;
              return next;
            })
          }
        />
      ) : tab === 'members' ? (
        <MembersTab team={team} onRetry={loadTeam} />
      ) : (
        <ApprovalsTab rows={approvals} onChanged={loadApprovals} />
      )}
    </div>
  );
}

/* ---------------- Roles ---------------- */

function RolesTab({
  roles,
  onSaved,
  onDeleted,
}: {
  roles: TeamRole[] | null;
  onSaved: (r: TeamRole) => void;
  onDeleted: (id: string) => void;
}) {
  const { can } = useAccess();
  const canManage = can('team', 'manage');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingPick, setPendingPick] = useState<string | null>(null);
  const [draft, setDraft] = useState<AdminPermissions>({});
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Open the first role that can be changed (Super admin can't).
  useEffect(() => {
    if (roles && (!selectedId || !roles.some(r => r.id === selectedId))) {
      setSelectedId(roles.find(r => !r.is_super)?.id ?? roles[0]?.id ?? null);
    }
  }, [roles, selectedId]);

  const role = roles?.find(r => r.id === selectedId) ?? null;
  useEffect(() => {
    if (role) setDraft(role.permissions);
    // Reset the draft when a different role is opened or the saved version changes.
  }, [role?.id, role?.updated_at]);

  const dirty = !!role && !role.is_super && !permissionsEqual(draft, role.permissions);
  const locked = !role || role.is_super || !canManage;

  const pick = (id: string) => {
    if (id === selectedId) return;
    if (dirty) setPendingPick(id);
    else setSelectedId(id);
  };

  const save = async () => {
    if (!role) return;
    setSaving(true);
    try {
      const r = await teamApi.updateRole(role.id, { permissions: draft });
      onSaved(r.data);
      toast.success(`${r.data.name} saved`, {
        description: `Applies to ${memberText(r.data.members ?? 0)} at their next click. It’s in Audit logs.`,
      });
    } catch (e) {
      toast.error('That didn’t save', { description: errorText(e) });
    } finally {
      setSaving(false);
    }
  };

  if (!roles) return <RowsSkeleton rows={6} />;

  return (
    <>
      <SectionCard
        icon={<KeyRound className="size-5 text-blue-brand" aria-hidden />}
        title="Roles"
        description="Each team member has one role. Pick a role to see and change what it can do."
      >
        <div role="radiogroup" aria-label="Roles" className="grid gap-3 p-6 sm:grid-cols-2 xl:grid-cols-3">
          {roles.map(r => {
            const on = r.id === selectedId;
            return (
              <button
                key={r.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => pick(r.id)}
                className={cn(
                  'flex min-h-[128px] flex-col rounded-[16px] border bg-white p-4 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
                  on ? 'border-blue-brand ring-1 ring-blue-brand' : 'border-line hover:bg-fill/60'
                )}
              >
                <span className="flex w-full items-center gap-2">
                  <RoleDot tint={r.tint} />
                  <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-ink">{r.name}</span>
                  <span className="shrink-0 rounded-[8px] bg-fill px-2 py-0.5 text-[12px] text-slate tabular-nums">
                    {memberText(r.members ?? 0)}
                  </span>
                </span>
                <span className="mt-2 line-clamp-2 text-[13px] text-slate">{r.description}</span>
                <span className="mt-auto pt-3 text-[13px] text-slate tabular-nums">
                  {r.manage_count} manage · {r.view_count} view only
                </span>
              </button>
            );
          })}
          {canManage ? (
            <button
              type="button"
              onClick={() => setCreating(true)}
              className="flex min-h-[128px] flex-col items-center justify-center gap-2 rounded-[16px] border border-dashed border-line bg-white/60 text-[14px] font-medium text-blue-press transition-colors duration-150 hover:bg-blue-tint focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              <Plus className="size-5" aria-hidden />
              Create a role
            </button>
          ) : null}
        </div>
      </SectionCard>

      {role ? (
        <SectionCard
          icon={<ShieldCheck className="size-5 text-blue-brand" aria-hidden />}
          title={`${role.name} permissions`}
          description={role.description}
          right={
            <div className="flex items-center gap-2">
              <span className="rounded-[8px] bg-fill px-2.5 py-1 text-[13px] text-slate tabular-nums">{memberText(role.members ?? 0)}</span>
              {canManage && !role.is_system ? (
                <Button
                  variant="outline"
                  className={rowRed}
                  disabled={!!role.members}
                  title={role.members ? 'Move everyone off this role first' : undefined}
                  onClick={() => setDeleting(true)}
                >
                  Delete role
                </Button>
              ) : null}
            </div>
          }
        >
          {role.is_super ? (
            <div className="px-6 pt-4">
              <Note tone="info" title="Super admin always has full access">
                It can’t be changed, so there’s always someone who can manage the team.
              </Note>
            </div>
          ) : !canManage ? (
            <div className="px-6 pt-4">
              <Note tone="info" title="You can look but not change">
                Only people who manage Team & roles can change permissions.
              </Note>
            </div>
          ) : null}
          <div className="pb-2 pt-2">
            {GROUPS.map(g => (
              <div key={g}>
                <h3 className="px-6 pb-1 pt-4 text-[13px] font-medium uppercase tracking-[0.04em] text-slate">{g}</h3>
                <ul>
                  {ADMIN_AREAS.filter(a => a.group === g).map(a => {
                    const level: AccessLevel = role.is_super ? 'manage' : accessFor({ permissions: draft }, a.key);
                    const changed = !role.is_super && level !== accessFor(role, a.key);
                    return (
                      <li key={a.key} className={cn('flex flex-wrap items-center gap-3 px-6 py-2.5', changed && 'bg-blue-tint/60')}>
                        <div className="min-w-0 flex-1">
                          <p className="text-[14px] font-medium text-ink">{a.label}</p>
                          <p className="text-[13px] text-slate">{a.description}</p>
                        </div>
                        <LevelSwitch
                          label={`${a.label} for ${role.name}`}
                          value={level}
                          disabled={locked}
                          onChange={l => setDraft(d => setLevel(d, a.key, l))}
                        />
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
          {!locked ? (
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-6 py-4">
              <p className="min-w-0 flex-1 text-[13px] text-slate">
                Changes apply to everyone with this role and are recorded in Audit logs.
              </p>
              <Button variant="outline" className={secondary} disabled={!dirty || saving} onClick={() => setDraft(role.permissions)}>
                Discard
              </Button>
              <Button className={primary} disabled={!dirty || saving} onClick={save}>
                {saving ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          ) : null}
        </SectionCard>
      ) : null}

      <CreateRoleDialog
        open={creating}
        roles={roles}
        startFrom={role && !role.is_super ? role : null}
        onClose={() => setCreating(false)}
        onCreated={r => {
          onSaved(r);
          setSelectedId(r.id);
          setCreating(false);
        }}
      />
      <RiskDialog
        open={deleting && !!role}
        title={`Delete the ${role?.name ?? ''} role?`}
        body="Nobody has it now. Invites waiting with this role are cancelled. This goes in the audit log."
        confirmLabel="Delete role"
        busyLabel="Deleting…"
        onCancel={() => setDeleting(false)}
        onConfirm={async () => {
          await teamApi.deleteRole(role!.id);
          toast.success(`${role!.name} deleted`);
          setDeleting(false);
          onDeleted(role!.id);
        }}
      />
      <RiskDialog
        open={!!pendingPick}
        title={`Discard your changes to ${role?.name ?? 'this role'}?`}
        body="You haven’t saved them. Nothing changes for anyone with this role."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        busyLabel="Discarding…"
        onCancel={() => setPendingPick(null)}
        onConfirm={async () => {
          setSelectedId(pendingPick);
          setPendingPick(null);
        }}
      />
    </>
  );
}

function CreateRoleDialog({
  open,
  roles,
  startFrom,
  onClose,
  onCreated,
}: {
  open: boolean;
  roles: TeamRole[];
  startFrom: TeamRole | null;
  onClose: () => void;
  onCreated: (r: TeamRole) => void;
}) {
  const ids = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [tint, setTint] = useState<RoleTint>('teal');
  const [copy, setCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setTint('teal');
    setCopy(!!startFrom);
    setError('');
    setTouched(false);
  }, [open, startFrom]);

  const taken = roles.some(r => r.name.toLowerCase() === name.trim().toLowerCase());
  const nameError = touched && (name.trim().length < 2 ? 'Give the role a name.' : taken ? 'There’s already a role with this name.' : '');
  const descError = touched && description.trim().length < 5 ? 'Say in a few words what this role does.' : '';

  const create = async () => {
    setTouched(true);
    if (name.trim().length < 2 || taken || description.trim().length < 5) return;
    setBusy(true);
    setError('');
    try {
      const r = await teamApi.createRole({
        name: name.trim(),
        description: description.trim(),
        tint,
        permissions: copy && startFrom ? startFrom.permissions : {},
      });
      toast.success(`${r.data.name} created`, { description: 'Set what it can do, then save.' });
      onCreated(r.data);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && !busy && onClose()}>
      <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-md">
        <div className="border-b border-line px-6 pb-5 pt-6 pr-12">
          <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">Create a role</DialogTitle>
          <DialogDescription className="mt-1.5 text-[14px] text-slate">Give it a name, then choose what it can do.</DialogDescription>
        </div>
        <form
          noValidate
          className="flex flex-col gap-4 px-6 py-5"
          onSubmit={e => {
            e.preventDefault();
            create();
          }}
        >
          <div>
            <Label htmlFor={`${ids}-name`} className="text-[14px] font-medium text-ink">
              Name
            </Label>
            <Input
              id={`${ids}-name`}
              value={name}
              maxLength={40}
              onChange={e => setName(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder="e.g. Logistics"
              aria-invalid={!!nameError}
              className="mt-2 h-11 rounded-[12px] border-line text-[15px] placeholder:text-faint"
            />
            {nameError ? <p className="mt-1.5 text-[13px] text-[#D9536A]">{nameError}</p> : null}
          </div>
          <div>
            <Label htmlFor={`${ids}-desc`} className="text-[14px] font-medium text-ink">
              What it does
            </Label>
            <Input
              id={`${ids}-desc`}
              value={description}
              maxLength={160}
              onChange={e => setDescription(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder="e.g. Books riders and tracks deliveries"
              aria-invalid={!!descError}
              className="mt-2 h-11 rounded-[12px] border-line text-[15px] placeholder:text-faint"
            />
            {descError ? <p className="mt-1.5 text-[13px] text-[#D9536A]">{descError}</p> : null}
          </div>
          <fieldset>
            <legend className="text-[14px] font-medium text-ink">Colour</legend>
            <div className="mt-2 flex gap-2">
              {ROLE_TINTS.map(t => (
                <label
                  key={t}
                  className={cn(
                    'grid size-9 cursor-pointer place-items-center rounded-[10px] border transition-colors duration-150 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue-brand',
                    tint === t ? 'border-ink' : 'border-line'
                  )}
                  style={{ backgroundColor: TINTS[t].bg }}
                >
                  <input type="radio" name={`${ids}-tint`} value={t} checked={tint === t} onChange={() => setTint(t)} className="sr-only" />
                  <span className="size-3 rounded-[4px]" style={{ backgroundColor: TINTS[t].solid }} />
                  <span className="sr-only">{t}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {startFrom ? (
            <label className="flex cursor-pointer items-center gap-3 text-[14px] text-ink">
              <input
                type="checkbox"
                checked={copy}
                onChange={e => setCopy(e.target.checked)}
                className="size-4 accent-[#4F7BFF]"
              />
              Start with what {startFrom.name} can do
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="text-[13px] text-[#D9536A]">
              {error}
            </p>
          ) : null}
        </form>
        <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-white px-6 pb-6 pt-0">
          <Button variant="outline" className={secondary} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button className={primary} disabled={busy} onClick={create}>
            {busy ? 'Creating…' : 'Create role'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Members ---------------- */

function MembersTab({ team, onRetry }: { team: TeamOverview | null; onRetry: () => void }) {
  const navigate = useNavigate();
  const rows = useMemo(() => (team ? [...team.members, ...team.suspended] : null), [team]);
  const pager = usePageOf(rows, 20);
  return (
    <SectionCard
      icon={<Users className="size-5 text-blue-brand" aria-hidden />}
      title="Members"
      description="Who has which role. Open someone to change it."
      right={
        <Link
          to="/settings/team"
          className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
        >
          Go to Team
        </Link>
      }
    >
      {!rows ? (
        <RowsSkeleton rows={5} />
      ) : !rows.length ? (
        <EmptyRows
          action={
            <Button variant="outline" className={secondary} onClick={onRetry}>
              Try again
            </Button>
          }
        >
          Nobody on the team yet.
        </EmptyRows>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-left">
            <thead className="border-b border-line">
              <tr>
                <th className={cn(th, 'pl-6')}>Name</th>
                <th className={th}>Role</th>
                <th className={th}>2-step</th>
                <th className={th}>Last active</th>
                <th className={cn(th, 'pr-6 text-right')}>
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pager.rows!.map(m => (
                <tr
                  key={m.id}
                  onClick={e => {
                    if (!(e.target as HTMLElement).closest('a,button')) navigate(`/settings/team/${m.id}`);
                  }}
                  className="cursor-pointer border-b border-line transition-colors duration-150 last:border-0 hover:bg-fill/60"
                >
                  <td className={cn(td, 'pl-6')}>
                    <PersonCell id={m.id} name={m.name} email={m.email} />
                  </td>
                  <td className={td}>
                    <div className="flex items-center gap-2">
                      <RoleChip role={m.role} />
                      {m.status === 'suspended' ? (
                        <span className="inline-flex h-[30px] items-center rounded-[9px] bg-[#FDF0F2] px-2.5 text-[13px] font-medium text-[#D9536A]">
                          Suspended
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className={td}>
                    <TwoStepChip on={m.two_factor} />
                  </td>
                  <td className={cn(td, 'text-[14px] text-ink')}>{lastSeen(m.last_active_at)}</td>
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
      )}
      <TablePager pager={pager} />
    </SectionCard>
  );
}

/* ---------------- Approvals ---------------- */

function ApprovalsTab({ rows, onChanged }: { rows: PendingApproval[] | null; onChanged: () => void }) {
  const { me, can } = useAccess();
  const canDecide = can('users', 'manage');
  const [approving, setApproving] = useState<PendingApproval | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pager = usePageOf(rows, 20);

  const decline = async (row: PendingApproval) => {
    setBusy(row.id);
    try {
      await peopleApi.decline(row.id);
      toast.success(`Declined for ${row.person.name}`, { description: 'Nothing changes for them.' });
      onChanged();
    } catch (e) {
      toast.error('That didn’t go through', { description: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <SectionCard
      icon={<ShieldCheck className="size-5 text-blue-brand" aria-hidden />}
      title="Approvals"
      description="Suspending a buyer, or pausing a seller with live auctions or money in escrow, needs a second admin. Whoever asked can’t approve it."
    >
      {!rows ? (
        <RowsSkeleton rows={3} />
      ) : !rows.length ? (
        <EmptyRows>Nothing waiting for a second admin.</EmptyRows>
      ) : (
        <ul>
          {pager.rows!.map(r => {
            const mine = r.asked_by?.id === me?.id;
            const what = r.kind === 'suspend' ? 'Suspend' : r.close_store ? 'Close store' : 'Pause listings';
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-4 border-b border-line px-6 py-4 last:border-0">
                <div className="min-w-[220px] flex-1">
                  <PersonCell
                    id={r.person.id}
                    name={r.person.name}
                    email={r.person.email}
                    to={r.person.type === 'seller' ? `/sellers/${r.person.id}` : `/buyers/${r.person.id}`}
                  />
                </div>
                <div className="min-w-[220px] flex-1">
                  <p className="text-[14px] font-medium text-ink">
                    {what} · {r.reason}
                  </p>
                  <p className="text-[13px] text-slate">
                    Asked by {r.asked_by?.name ?? 'someone'} · {dayLabel(r.asked_at)}
                    {r.until ? ` · until ${dayLabel(r.until)}` : ''}
                  </p>
                  {r.note ? <p className="mt-0.5 text-[13px] text-slate">“{r.note}”</p> : null}
                </div>
                {canDecide ? (
                  <div className="flex gap-2">
                    <Button variant="outline" className={rowSecondary} disabled={busy === r.id} onClick={() => decline(r)}>
                      Decline
                    </Button>
                    <Button
                      variant="outline"
                      className={rowRed}
                      disabled={busy === r.id || mine}
                      title={mine ? 'You asked for this, so someone else approves it' : undefined}
                      onClick={() => setApproving(r)}
                    >
                      Approve
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <TablePager pager={pager} />
      <RiskDialog
        open={!!approving}
        title={approving?.kind === 'suspend' ? `Suspend ${approving?.person.name}?` : `Pause listings for ${approving?.person.name}?`}
        body={`${approving?.asked_by?.name ?? 'Someone'} asked: ${approving?.reason}. ${
          approving?.kind === 'suspend'
            ? 'They’re signed out and can’t bid or pay until someone restores them.'
            : 'Their live auctions pause, new listings are blocked and payouts are held until someone restores them.'
        }`}
        confirmLabel={approving?.kind === 'suspend' ? 'Approve and suspend' : 'Approve and pause'}
        busyLabel="Approving…"
        onCancel={() => setApproving(null)}
        onConfirm={async () => {
          await peopleApi.approve(approving!.id);
          toast.success('Approved', { description: 'We’ve emailed them.' });
          setApproving(null);
          onChanged();
        }}
      />
    </SectionCard>
  );
}

