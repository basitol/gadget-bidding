import { useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useSearchParams } from 'react-router-dom';
import { RotateCcw, Search } from 'lucide-react';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { usePagedRows } from '@/components/TablePager';
import { StatCardSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { compactMoney, money } from '@/lib/format';
import { moneyApi, type RefundRow, type RefundTab, type RefundsPage as RefundsData } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { LinkButton, PagedRowsState, StatCard, plural } from '@/pages/people/shared';
import { IconTile, MoneyChip, REFUND_STATUS, num, shortWhen, td, th } from './shared';

/**
 * Payouts & escrow › Refunds. A refund goes back the way the buyer paid (card/bank through Paystack,
 * or their wallet). Case refunds go by themselves when the hub marks the item received; there's no
 * approval step today.
 */

const TABS: { key: RefundTab; label: string }[] = [
  { key: 'waiting', label: 'Waiting for item' },
  { key: 'processing', label: 'Processing' },
  { key: 'done', label: 'Done' },
  { key: 'failed', label: 'Failed' },
];

const EMPTY: Record<RefundTab, string> = {
  waiting: 'No refunds waiting. When a case is decided for the buyer, it shows here until the item is back at the hub.',
  processing: 'Nothing being sent right now.',
  done: 'No refunds yet.',
  failed: 'No refunds failed.',
};

export function RefundsPage() {
  const [params] = useSearchParams();
  const tab = TABS.find(t => t.key === params.get('tab'))?.key ?? 'waiting';
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [meta, setMeta] = useState<Pick<RefundsData, 'counts' | 'stats'> | null>(null);
  const rows = usePagedRows(
    page =>
      moneyApi.refunds(tab, page, applied).then(r => {
        setMeta({ counts: r.counts, stats: r.stats });
        return r;
      }),
    `${tab}|${applied}`
  );

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Refunds" description="Refunds to buyers from Gadgets Bidding escrow." path="/refunds" />
      <h1 className="sr-only">Refunds</h1>
      {meta ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            icon="shield"
            label="Waiting for the item"
            value={money(meta.stats.waiting.amount)}
            caption={`${plural(meta.stats.waiting.count, 'refund', 'refunds')} · goes when the hub has it`}
          />
          <StatCard
            icon="bell"
            label="Processing"
            value={money(meta.stats.processing.amount)}
            caption={plural(meta.stats.processing.count, 'refund being sent', 'refunds being sent')}
          />
          <StatCard
            icon="wallet"
            label="Refunded this week"
            value={compactMoney(meta.stats.refunded_this_week.amount)}
            caption={plural(meta.stats.refunded_this_week.buyers, 'buyer', 'buyers')}
          />
          <StatCard
            icon="tag"
            label="Taken from sellers"
            value={money(meta.stats.taken_from_sellers_this_week.amount)}
            caption="Payouts stopped this week"
          />
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <StatCardSkeleton key={i} />
          ))}
        </div>
      )}

      <TabBar
        label="Refunds"
        active={tab}
        items={TABS.map(t => ({ ...t, to: t.key === 'waiting' ? '/refunds' : `/refunds?tab=${t.key}`, count: meta ? meta.counts[t.key] : null }))}
      />

      <SectionCard
        icon={<IconTile icon={RotateCcw} tint="violet" />}
        title="Refunds"
        description="Refunds go back the way the buyer paid. Card refunds usually show in 3–5 working days."
      >
        <form
          role="search"
          className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-3"
          onSubmit={e => {
            e.preventDefault();
            setApplied(search.trim());
          }}
        >
          <label className="relative min-w-[220px] flex-1 sm:max-w-sm">
            <span className="sr-only">Search refunds</span>
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate" />
            <Input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="RF-…, order GV-…, buyer"
              className="h-10 rounded-[12px] bg-white pl-9 text-[14px] placeholder:text-faint"
            />
          </label>
          <Button type="submit" variant="outline" className={cn(secondary, 'px-4')}>
            Search
          </Button>
        </form>
        <PagedRowsState state={rows} what="refunds" empty={applied ? `Nothing matches “${applied}”.` : EMPTY[tab]}>
          {list => <RefundTable rows={list} />}
        </PagedRowsState>
      </SectionCard>
    </div>
  );
}

function RefundTable({ rows }: { rows: RefundRow[] }) {
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full min-w-[860px] border-collapse text-left">
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={cn(th, 'pl-6')}>Refund</th>
            <th scope="col" className={th}>Order</th>
            <th scope="col" className={th}>Buyer</th>
            <th scope="col" className={th}>Reason</th>
            <th scope="col" className={cn(th, 'text-right')}>Amount</th>
            <th scope="col" className={th}>Status</th>
            <th scope="col" className={cn(th, 'pr-6')}>
              <span className="sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const chip = REFUND_STATUS[r.status];
            return (
              <tr key={r.key} className="border-b border-line last:border-0">
                <td className={cn(td, 'pl-6')}>
                  <div className="text-[14px] font-medium text-ink">{r.code}</div>
                  <div className="text-[13px] text-slate">{shortWhen(r.at)}</div>
                </td>
                <td className={td}>
                  {r.order ? (
                    <Link
                      to={`/orders?search=${encodeURIComponent(r.order.number)}`}
                      className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                    >
                      {r.order.number}
                    </Link>
                  ) : (
                    '—'
                  )}
                  {r.order?.title ? <div className="max-w-[180px] truncate text-[13px] text-slate">{r.order.title}</div> : null}
                </td>
                <td className={cn(td, 'text-[14px] text-ink')}>{r.buyer?.name ?? '—'}</td>
                <td className={cn(td, 'max-w-[260px] text-[14px] text-ink')}>{r.reason}</td>
                <td className={cn(td, num)}>
                  <div className="text-[15px] font-medium text-ink">{money(r.amount)}</div>
                  <div className="text-[13px] text-slate">{r.destination === 'wallet' ? 'To wallet' : r.method ?? '—'}</div>
                </td>
                <td className={td}>
                  <MoneyChip tone={chip.tone}>{chip.text}</MoneyChip>
                </td>
                <td className={cn(td, 'pr-6 text-right')}>
                  <LinkButton to={`/refunds/${r.key}`} label={`Open refund ${r.code}`}>
                    Open
                  </LinkButton>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
