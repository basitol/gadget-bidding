import { useEffect, useMemo, useState } from 'react';
import { TabBar } from '@/components/tabs';
import { AlertCircle } from 'lucide-react';
import { adminApi, type AttentionItem, type ReviewQueue } from '@/api';
import { AttentionTable, SectionCard } from '@/components/attention';
import { TablePager, usePageOf } from '@/components/TablePager';
import { ErrorAlert, PageHeader } from '@/components/shared';
import { Skeleton } from '@/components/ui/skeleton';

const FILTERS: { key: 'all' | AttentionItem['kind']; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'kyb', label: 'Seller KYB' },
  { key: 'listing', label: 'Listing review' },
  { key: 'hub', label: 'Inspection hub' },
  { key: 'dispute', label: 'Disputes' },
  { key: 'payouts', label: 'Payouts' },
];

/** Everything waiting on the team across queues, soonest due first. */
export function TasksPage() {
  const [items, setItems] = useState<AttentionItem[] | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('all');
  const [now, setNow] = useState(Date.now());
  const [targets, setTargets] = useState<Record<ReviewQueue, number> | null>(null);

  useEffect(() => {
    const load = () =>
      adminApi
        .tasks()
        .then(r => {
          setItems(r.data.items);
          setTargets(r.data.targets ?? null);
          setNow(Date.now());
          setError('');
        })
        .catch(err => setError(err.message || "Couldn't load tasks"));
    load();
    const t = window.setInterval(load, 30_000);
    return () => window.clearInterval(t);
  }, []);

  const shown = useMemo(() => (items ?? []).filter(i => filter === 'all' || i.kind === filter), [items, filter]);
  const pager = usePageOf(shown, 20, filter);
  const countOf = (k: string) => (items ?? []).filter(i => k === 'all' || i.kind === k).length;

  return (
    <div>
      <PageHeader
        title="My tasks"
        description={
          targets
            ? `Everything waiting on the team, soonest due first. Due times count from our targets: seller checks ${targets.kyb} hours, listings ${targets.listing} hours, hub check ${targets.hub} hours, cases ${targets.dispute} hours.`
            : 'Everything waiting on the team, soonest due first.'
        }
        path="/tasks"
      />
      <ErrorAlert>{error}</ErrorAlert>
      <TabBar
        label="Filter tasks"
        className="mb-4"
        active={filter}
        onSelect={setFilter}
        items={FILTERS.map(f => ({ ...f, count: items ? countOf(f.key) : null }))}
      />
      <SectionCard
        icon={<AlertCircle className="size-[18px] text-[#DB7A2E]" />}
        title="Needs attention"
        meta={items ? `${shown.length} open` : undefined}
      >
        {items === null ? (
          error ? <p className="px-6 py-8 text-[15px] text-slate">Tasks didn't load. Refresh the page to try again.</p> : <Skeleton className="m-6 h-40" />
        ) : shown.length ? (
          <>
            <AttentionTable items={pager.rows!} now={now} />
            <TablePager pager={pager} />
          </>
        ) : (
          <p className="px-6 py-8 text-[15px] text-slate">Nothing waiting here. This queue is clear.</p>
        )}
      </SectionCard>
    </div>
  );
}
