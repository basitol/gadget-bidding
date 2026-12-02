import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bike, Plus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { Note, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Seo } from '@/components/Seo';
import { StatCardSkeleton, TableSkeleton, usePageCrumb } from '@/components/states';
import { TablePager, usePageOf } from '@/components/TablePager';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { refreshQueues } from '@/hooks/useQueues';
import { hubApi, type HubDeliveries, type RiderJobRow, type RiderRow } from '@/lib/hubApi';
import { cn } from '@/lib/utils';
import { Avatar, EmptyRows, RowsError, StatCard, primary, rowSecondary, td, th } from '@/pages/people/shared';
import { Card, HubNav, ToneChip, errText, useLoad } from './shared';

/**
 * /backoffice/riders — Riders & deliveries (design: Hub & riders › Riders & deliveries). Today's
 * jobs (pickups from shops, deliveries to buyers, returns to sellers' shops) with their rider and
 * window, and our riders.
 */

const RIDER_STATUS: Record<RiderRow['status'], { text: string; tone: 'info' | 'ok' | 'neutral' }> = {
  on_job: { text: 'On a job', tone: 'info' },
  free: { text: 'Free', tone: 'ok' },
  off: { text: 'Off today', tone: 'neutral' },
};

const NONE = '__none__';

export function RidersPage() {
  usePageCrumb('Riders & deliveries');
  const desk = useLoad(() => hubApi.deliveries());
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const jobs = usePageOf(desk.data?.jobs ?? null, 10);
  const riders = usePageOf(desk.data?.riders ?? null, 10);

  const run = async (key: string, fn: () => Promise<{ message?: string }>, ok?: string) => {
    setBusy(key);
    try {
      const res = await fn();
      toast.success(ok ?? res.message ?? 'Saved');
      desk.reload();
      refreshQueues();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const s = desk.data?.stats;
  const onTime = s?.on_time_week;
  const working = desk.data ? desk.data.riders.filter(r => r.status !== 'off') : [];
  return (
    <div className="pb-16">
      <Seo title="Riders & deliveries" path="/backoffice/riders" noindex />
      <HubNav />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {!s || !onTime ? (
          Array.from({ length: 4 }, (_, i) => <StatCardSkeleton key={i} />)
        ) : (
          <>
            <StatCard
              icon="truck"
              label="Jobs today"
              value={String(s.jobs_today)}
              caption={[
                `${s.deliveries} ${s.deliveries === 1 ? 'delivery' : 'deliveries'}`,
                `${s.pickups} ${s.pickups === 1 ? 'pickup' : 'pickups'}`,
                ...(s.returns ? [`${s.returns} back to sellers`] : []),
              ].join(' · ')}
            />
            <StatCard
              icon="bell"
              label="Need a rider"
              value={String(s.need_rider)}
              caption={s.need_rider ? 'Pick a rider for each one below' : 'Every job has a rider'}
            />
            <StatCard
              icon="shield"
              label="On time this week"
              value={onTime.total ? `${Math.round((onTime.on_time / onTime.total) * 100)}%` : '—'}
              caption={onTime.total ? `${onTime.on_time} of ${onTime.total} within their window` : 'No finished jobs with a window yet'}
            />
            <StatCard
              icon="idcard"
              label="Riders today"
              value={String(working.length)}
              caption={`${working.filter(r => r.status === 'free').length} free · ${desk.data!.riders.length - working.length} off today`}
            />
          </>
        )}
      </div>

      {desk.error && !desk.data ? (
        <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90">
          <RowsError error={desk.error} onRetry={desk.reload} what="today’s jobs" />
        </section>
      ) : !desk.data ? (
        <TableSkeleton rows={5} />
      ) : (
        <div className="flex flex-col gap-6">
          <Card
            icon={<Bike className="size-5 text-[#DB7A2E]" aria-hidden />}
            tint="bg-[#FFF6EE]"
            title="Today’s jobs"
            description="Pickups from shops to the hub, deliveries from the hub to buyers, and items going back to sellers."
          >
            {jobs.rows && jobs.rows.length ? (
              <div className={cn('overflow-x-auto transition-opacity duration-150', desk.loading && 'opacity-60')}>
                <table className="w-full min-w-[900px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line">
                      <th scope="col" className={cn(th, 'pl-6')}>Job</th>
                      <th scope="col" className={th}>From → to</th>
                      <th scope="col" className={th}>Window</th>
                      <th scope="col" className={th}>Rider</th>
                      <th scope="col" className={th}>Status</th>
                      <th scope="col" className={cn(th, 'pr-6 text-right')}>
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.rows.map(j => (
                      <JobRow key={j.key} job={j} data={desk.data!} busy={busy === j.key} run={run} />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyRows>No rider jobs today. Pickups show here when a seller books one; deliveries once an item passes the check.</EmptyRows>
            )}
            <TablePager pager={jobs} />
          </Card>

          <Card
            icon={<Users className="size-5 text-[#3E6AF0]" aria-hidden />}
            tint="bg-blue-tint"
            title="Riders"
            description="Who rides for us. Give each job to one of them."
            right={
              <Button variant="outline" className={cn(secondary, 'px-3.5')} onClick={() => setAdding(true)}>
                <Plus className="size-4" aria-hidden />
                Add rider
              </Button>
            }
          >
            {riders.rows && riders.rows.length ? (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line">
                      <th scope="col" className={cn(th, 'pl-6')}>Rider</th>
                      <th scope="col" className={th}>Bike</th>
                      <th scope="col" className={th}>Status</th>
                      <th scope="col" className={cn(th, 'text-right')}>Today</th>
                      <th scope="col" className={cn(th, 'pr-6 text-right')}>
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {riders.rows.map(r => (
                      <tr key={r.id} className="border-b border-line last:border-0">
                        <td className={cn(td, 'pl-6')}>
                          <div className="flex items-center gap-3">
                            <Avatar name={r.name} seed={r.id} />
                            <div className="min-w-0">
                              <div className="truncate text-[15px] font-medium text-ink">{r.name}</div>
                              <div className="text-[13px] tabular-nums text-slate">{r.phone}</div>
                            </div>
                          </div>
                        </td>
                        <td className={cn(td, 'text-[14px] text-ink')}>{r.bike_plate || '—'}</td>
                        <td className={td}>
                          <ToneChip tone={RIDER_STATUS[r.status].tone}>{RIDER_STATUS[r.status].text}</ToneChip>
                        </td>
                        <td className={cn(td, 'text-right text-[14px] tabular-nums text-ink')}>{r.today}</td>
                        <td className={cn(td, 'pr-6')}>
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="outline"
                              className={rowSecondary}
                              disabled={busy === r.id}
                              onClick={() =>
                                run(
                                  r.id,
                                  () => hubApi.updateRider(r.id, { off_today: r.status !== 'off' }),
                                  r.status === 'off' ? `${r.name} is back on today` : `${r.name} is off today`
                                )
                              }
                            >
                              {r.status === 'off' ? 'Back on today' : 'Off today'}
                            </Button>
                            <Button
                              variant="outline"
                              className={cn(redOutline, 'h-9 px-3.5')}
                              disabled={busy === r.id}
                              onClick={async () => {
                                const ok = await confirm({
                                  title: `Remove ${r.name}?`,
                                  description: `${r.name} won’t be on the rider list any more. Jobs they already did keep their name.`,
                                  confirmLabel: 'Remove rider',
                                  danger: true,
                                });
                                if (ok) run(r.id, () => hubApi.updateRider(r.id, { removed: true }), `${r.name} removed`);
                              }}
                            >
                              Remove
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyRows>No riders yet. Add the people who ride for us, then give them jobs.</EmptyRows>
            )}
            <TablePager pager={riders} />
          </Card>
        </div>
      )}

      <AddRiderDialog
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={() => {
          setAdding(false);
          desk.reload();
        }}
      />
    </div>
  );
}

function JobRow({
  job: j,
  data,
  busy,
  run,
}: {
  job: RiderJobRow;
  data: HubDeliveries;
  busy: boolean;
  run: (key: string, fn: () => Promise<{ message?: string }>, ok?: string) => void;
}) {
  const open = j.status === 'needs_rider' || j.status === 'assigned';
  const riders = data.riders.filter(r => r.status !== 'off' || r.id === j.rider?.id);
  const windows = j.window && !data.windows.some(w => w.start === j.window!.start) ? [j.window, ...data.windows] : data.windows;
  return (
    <tr className="border-b border-line last:border-0">
      <td className={cn(td, 'pl-6')}>
        <Link
          to={`/backoffice/orders/${j.order_id}`}
          className="block text-[15px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
        >
          {j.number}
        </Link>
        <div className="max-w-[220px] truncate text-[13px] text-slate">
          {j.title} · {j.order_number}
        </div>
      </td>
      <td className={cn(td, 'text-[14px] text-ink')}>
        {j.from} → {j.to}
      </td>
      <td className={cn(td, 'text-[14px] text-ink')}>
        {j.window_editable ? (
          <Select
            value={j.window?.start ?? NONE}
            disabled={busy}
            onValueChange={v =>
              run(`${j.order_id}:${j.kind}`, () => hubApi.updateJob(j.order_id, j.kind, { window_start: v === NONE ? null : v }), 'Window saved')
            }
          >
            <SelectTrigger size="sm" aria-label={`Window for ${j.number}`} className="w-[230px] rounded-[10px] border-line">
              <SelectValue placeholder="Pick a window" />
            </SelectTrigger>
            <SelectContent position="popper" className="z-[100] bg-white">
              <SelectItem value={NONE}>No window yet</SelectItem>
              {windows.map(w => (
                <SelectItem key={w.start} value={w.start}>
                  {w.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="whitespace-nowrap">{j.window ? (j.kind === 'pickup' ? `${j.window.label} · booked` : j.window.label) : '—'}</span>
        )}
      </td>
      <td className={td}>
        {open ? (
          <Select
            value={j.rider?.id ?? NONE}
            disabled={busy}
            onValueChange={v =>
              run(
                `${j.order_id}:${j.kind}`,
                () => hubApi.updateJob(j.order_id, j.kind, { rider_id: v === NONE ? null : v }),
                v === NONE ? 'Rider taken off the job' : 'Rider assigned'
              )
            }
          >
            <SelectTrigger size="sm" aria-label={`Rider for ${j.number}`} className="w-[180px] rounded-[10px] border-line">
              <SelectValue placeholder="Assign…" />
            </SelectTrigger>
            <SelectContent position="popper" className="z-[100] bg-white">
              <SelectItem value={NONE}>Assign…</SelectItem>
              {riders.map(r => (
                <SelectItem key={r.id} value={r.id}>
                  {r.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="text-[14px] text-ink">{j.rider?.name ?? '—'}</span>
        )}
      </td>
      <td className={td}>
        <ToneChip tone={j.tone}>{j.status_label}</ToneChip>
        {j.status === 'done' && j.on_time === false ? <div className="mt-1 text-[13px] text-[#DB7A2E]">After its window</div> : null}
      </td>
      <td className={cn(td, 'pr-6 text-right')}>
        {j.status === 'assigned' ? (
          <Button
            variant="outline"
            className={rowSecondary}
            disabled={busy}
            onClick={() =>
              run(
                `${j.order_id}:${j.kind}`,
                () => hubApi.jobOut(j.order_id, j.kind),
                j.kind === 'pickup' ? `${j.rider?.name ?? 'The rider'} has it. It’s on its way to the hub` : `${j.number} is with ${j.rider?.name ?? 'the rider'}`
              )
            }
          >
            {j.kind === 'pickup' ? 'Rider has it' : 'Hand to rider'}
          </Button>
        ) : j.status === 'out' && j.kind !== 'pickup' ? (
          <Button
            variant="outline"
            className={rowSecondary}
            disabled={busy}
            onClick={() => run(`${j.order_id}:${j.kind}`, () => hubApi.jobDone(j.order_id, j.kind), `${j.number} done`)}
          >
            {j.kind === 'delivery' ? 'Delivered' : 'Back at their shop'}
          </Button>
        ) : j.status === 'out' ? (
          <Link
            to={`/backoffice?code=${encodeURIComponent(j.order_number)}`}
            className="inline-flex h-9 items-center rounded-[10px] border border-line bg-white px-3.5 text-[14px] font-medium text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
          >
            Check in
          </Link>
        ) : null}
      </td>
    </tr>
  );
}

function AddRiderDialog({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: () => void }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [plate, setPlate] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const ids = { name: useId(), phone: useId(), plate: useId() };
  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await hubApi.addRider({ full_name: name.trim(), phone: phone.trim(), ...(plate.trim() ? { bike_plate: plate.trim() } : {}) });
      toast.success(`${name.trim()} added`);
      setName('');
      setPhone('');
      setPlate('');
      onAdded();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add a rider</DialogTitle>
          <DialogDescription>They’ll show in the rider list for pickups, deliveries and returns.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={e => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.name}>Full name</Label>
            <Input id={ids.name} value={name} onChange={e => setName(e.target.value)} className="rounded-[12px]" />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.phone}>Phone</Label>
            <Input id={ids.phone} value={phone} inputMode="tel" onChange={e => setPhone(e.target.value)} placeholder="0803 000 4521" className="rounded-[12px]" />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={ids.plate}>Bike plate (optional)</Label>
            <Input id={ids.plate} value={plate} onChange={e => setPlate(e.target.value.toUpperCase())} placeholder="KJA 274 QK" className="rounded-[12px]" />
          </div>
          {error ? <Note tone="danger" title={error} /> : null}
          <DialogFooter>
            <Button type="button" variant="outline" className={secondary} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" className={primary} disabled={saving || name.trim().length < 2 || !phone.trim()}>
              {saving ? 'Adding…' : 'Add rider'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
