import { useId, useMemo, useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useSearchParams } from 'react-router-dom';
import { Search } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi } from '@/api';
import { Seo } from '@/components/Seo';
import { Icon3d } from '@/components/shell/Icon3d';
import { StatCardSkeleton, TableSkeleton, usePageCrumb } from '@/components/states';
import { TablePager, usePageOf } from '@/components/TablePager';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { refreshQueues } from '@/hooks/useQueues';
import { hubApi, type StockFilter, type StockRow } from '@/lib/hubApi';
import { cn } from '@/lib/utils';
import { EmptyRows, LinkButton, RowsError, StatCard, rowPrimary, rowSecondary, td, th } from '@/pages/people/shared';
import { Card, HubNav, ItemThumb, ToneChip, errText, useLoad } from './shared';

/**
 * /backoffice/stock — what's on our shelves (design: Hub & riders › Hub stock): items at the hub,
 * their shelf, where each one stands, how long it's been here and the next step. Items waiting for
 * their seller also show how long they've waited and the storage charged so far.
 */

type Filter = 'all' | StockFilter;
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'inspect', label: 'Waiting inspection' },
  { key: 'rider', label: 'Ready for rider' },
  { key: 'pickup', label: 'Ready for pickup' },
  { key: 'collect', label: 'Seller to collect' },
];

export function HubStockPage() {
  usePageCrumb('Hub stock');
  const stock = useLoad(() => hubApi.stock());
  const [params, setParams] = useSearchParams();
  const filter = (FILTERS.find(f => f.key === params.get('filter'))?.key ?? 'all') as Filter;
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const searchId = useId();

  const rows = useMemo(() => {
    const all = stock.data?.rows ?? null;
    if (!all) return null;
    const needle = q.trim().toLowerCase();
    return all.filter(
      r =>
        (filter === 'all' || r.filter === filter) &&
        (!needle ||
          r.order_number.toLowerCase().includes(needle) ||
          r.title.toLowerCase().includes(needle) ||
          (r.shelf ?? '').toLowerCase().includes(needle) ||
          (r.store ?? '').toLowerCase().includes(needle))
    );
  }, [stock.data, filter, q]);
  const pager = usePageOf(rows, 10, `${filter}|${q}`);

  const setFilter = (f: Filter) => {
    const next = new URLSearchParams(params);
    if (f === 'all') next.delete('filter');
    else next.set('filter', f);
    setParams(next, { replace: true });
  };

  const run = async (key: string, fn: () => Promise<{ message?: string }>, ok: string) => {
    setBusy(key);
    try {
      const res = await fn();
      toast.success(res.message || ok);
      stock.reload();
      refreshQueues();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const s = stock.data?.stats;
  return (
    <div className="pb-16">
      <Seo title="Hub stock" path="/backoffice/stock" noindex />
      <HubNav />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {!s ? (
          Array.from({ length: 4 }, (_, i) => <StatCardSkeleton key={i} />)
        ) : (
          <>
            <StatCard icon="box" label="On the shelves" value={String(s.on_shelves)} caption="Items at the hub now" />
            <StatCard
              icon="phonecheck"
              label="To inspect"
              value={String(s.to_inspect)}
              caption={`Check within ${s.inspect_within_hours} hours of arrival`}
            />
            <StatCard
              icon="truck"
              label="Going out today"
              value={String(s.going_out_today.riders + s.going_out_today.pickups)}
              caption={`${s.going_out_today.riders} by rider · ${s.going_out_today.pickups} buyer ${s.going_out_today.pickups === 1 ? 'pickup' : 'pickups'}`}
            />
            <StatCard icon="bell" label="Over 7 days" value={String(s.over_week)} caption="At the hub more than a week" />
          </>
        )}
      </div>

      <div className="mb-5">
        <TabBar
          label="Stage"
          items={FILTERS.map(f => ({ ...f, count: stock.data ? stock.data.counts[f.key] : undefined }))}
          active={filter}
          onSelect={setFilter}
        />
      </div>

      {stock.error && !stock.data ? (
        <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90">
          <RowsError error={stock.error} onRetry={stock.reload} what="the hub stock" />
        </section>
      ) : !stock.data ? (
        <TableSkeleton rows={6} />
      ) : (
        <Card
          icon={<Icon3d name="box" size={26} />}
          tint="bg-[#FFF6EE]"
          title="What’s on the shelves"
          description={stock.data.hub.address}
          right={
            <div className="relative w-64 max-w-full">
              <label htmlFor={searchId} className="sr-only">
                Search the shelves
              </label>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-hint" aria-hidden />
              <Input
                id={searchId}
                value={q}
                onChange={e => setQ(e.target.value)}
                placeholder="Order, item or shelf"
                className="h-10 rounded-[12px] border-line bg-fill pl-9"
              />
            </div>
          }
        >
          {pager.rows && pager.rows.length ? (
            <div className={cn('overflow-x-auto transition-opacity duration-150', stock.loading && 'opacity-60')}>
              <table className="w-full min-w-[860px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-line">
                    <th scope="col" className={cn(th, 'pl-6')}>Item</th>
                    <th scope="col" className={th}>Shelf</th>
                    <th scope="col" className={th}>Stage</th>
                    <th scope="col" className={th}>At hub</th>
                    <th scope="col" className={th}>Next</th>
                    <th scope="col" className={cn(th, 'pr-6 text-right')}>
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pager.rows.map(r => (
                    <tr key={r.order_id} className="border-b border-line last:border-0">
                      <td className={cn(td, 'pl-6')}>
                        <div className="flex min-w-0 items-center gap-3">
                          <ItemThumb src={r.image} alt="" size={40} />
                          <div className="min-w-0">
                            <Link
                              to={`/backoffice/orders/${r.order_id}`}
                              className="block truncate text-[15px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                            >
                              {r.title}
                            </Link>
                            <div className="truncate text-[13px] text-slate">
                              {r.order_number} · {r.sub}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className={td}>
                        <ShelfCell row={r} onSaved={stock.reload} />
                      </td>
                      <td className={td}>
                        <ToneChip tone={r.tone}>{r.stage_label}</ToneChip>
                      </td>
                      <td className={cn(td, 'whitespace-nowrap text-[14px]', r.days > 7 ? 'font-medium text-[#D9536A]' : 'text-ink')}>
                        {r.at_hub_label}
                        {r.storage ? <StorageLine storage={r.storage} /> : null}
                      </td>
                      <td className={cn(td, 'text-[14px] text-ink')}>{r.next}</td>
                      <td className={cn(td, 'pr-6 text-right')}>
                        <RowAction row={r} busy={busy === r.order_id} run={run} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyRows>
              {q.trim()
                ? 'Nothing on the shelves matches that.'
                : filter === 'all'
                  ? 'The shelves are empty. Items show here once they’re checked in.'
                  : 'Nothing at this stage right now.'}
            </EmptyRows>
          )}
          <TablePager pager={pager} />
        </Card>
      )}
    </div>
  );
}

const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const dayShort = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Africa/Lagos' });

/** Under "At hub" for items waiting for their seller: days waiting and the storage charged so far. */
function StorageLine({ storage: st }: { storage: NonNullable<StockRow['storage']> }) {
  const waiting = `Waiting ${st.days} ${st.days === 1 ? 'day' : 'days'}`;
  const fee =
    st.fee_so_far > 0
      ? `${naira(st.fee_so_far)} storage so far`
      : `Free until ${dayShort(st.free_until)}`;
  return (
    <div className="mt-0.5 text-[13px] font-normal">
      <div className="text-slate">{waiting}</div>
      <div className={st.fee_so_far > 0 ? 'font-medium text-[#DB7A2E]' : 'text-slate'}>{fee}</div>
      {st.may_dispose ? <div className="font-medium text-[#D9536A]">Over 30 days · may be disposed of</div> : null}
    </div>
  );
}

function RowAction({
  row: r,
  busy,
  run,
}: {
  row: StockRow;
  busy: boolean;
  run: (key: string, fn: () => Promise<{ message?: string }>, ok: string) => void;
}) {
  switch (r.action.kind) {
    case 'inspect':
      return (
        <Link
          to={`/backoffice/orders/${r.order_id}`}
          className={cn(rowPrimary, 'inline-flex items-center bg-blue-brand font-medium text-white hover:bg-blue-press')}
        >
          Inspect
        </Link>
      );
    case 'ready_pickup':
      return (
        <Button
          variant="outline"
          className={rowSecondary}
          disabled={busy}
          onClick={() =>
            run(r.order_id, async () => {
              await adminApi.updateOrder(r.order_id, { fulfillment_status: 'shipped' });
              return {};
            }, `${r.order_number} is ready for the buyer to collect`)
          }
        >
          {busy ? 'Saving…' : 'Ready for pickup'}
        </Button>
      );
    case 'hand_to_rider':
      return (
        <Button
          variant="outline"
          className={rowSecondary}
          disabled={busy || !r.job_kind}
          onClick={() => run(r.order_id, () => hubApi.jobOut(r.order_id, r.job_kind!), `${r.order_number} is with the rider`)}
        >
          {busy ? 'Saving…' : 'Hand to rider'}
        </Button>
      );
    case 'assign_rider':
      return <LinkButton to="/backoffice/riders">{r.action.label}</LinkButton>;
    case 'collect':
      return (
        <LinkButton to={`/backoffice?mode=collection&code=${encodeURIComponent(r.action.code ?? r.order_number)}`}>
          Mark collected
        </LinkButton>
      );
    default:
      return <LinkButton to={`/backoffice/orders/${r.order_id}`}>Open</LinkButton>;
  }
}

/** The shelf code, editable in place ("A-03"). */
function ShelfCell({ row, onSaved }: { row: StockRow; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(row.shelf ?? '');
  const [saving, setSaving] = useState(false);
  const id = useId();
  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => {
          setValue(row.shelf ?? '');
          setEditing(true);
        }}
        aria-label={row.shelf ? `Shelf ${row.shelf}. Change it` : `Add a shelf for ${row.order_number}`}
        className={cn(
          'h-9 rounded-[10px] px-2 text-[14px] tabular-nums transition-colors duration-150 hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand',
          row.shelf ? 'font-medium text-ink' : 'text-blue-press'
        )}
      >
        {row.shelf ?? 'Add'}
      </button>
    );
  }
  const save = async () => {
    setSaving(true);
    try {
      await hubApi.setShelf(row.order_id, value.trim());
      setEditing(false);
      onSaved();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form
      className="flex items-center gap-1.5"
      onSubmit={e => {
        e.preventDefault();
        void save();
      }}
    >
      <label htmlFor={id} className="sr-only">
        Shelf for {row.order_number}
      </label>
      <Input
        id={id}
        autoFocus
        value={value}
        onChange={e => setValue(e.target.value.toUpperCase().slice(0, 12))}
        onKeyDown={e => e.key === 'Escape' && setEditing(false)}
        placeholder="A-03"
        className="h-9 w-20 rounded-[10px] border-line bg-white px-2 text-[14px]"
      />
      <Button type="submit" variant="outline" className={cn(rowSecondary, 'px-2.5')} disabled={saving}>
        {saving ? '…' : 'Save'}
      </Button>
    </form>
  );
}
