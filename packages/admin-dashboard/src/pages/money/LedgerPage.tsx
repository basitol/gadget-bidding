import { useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useSearchParams } from 'react-router-dom';
import { List, Search } from 'lucide-react';
import { toast } from 'sonner';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { usePagedRows } from '@/components/TablePager';
import { StatCardSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { money } from '@/lib/format';
import { moneyApi, type LedgerEntry, type LedgerFilter, type LedgerKind, type LedgerPage as LedgerData } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { PagedRowsState, StatCard, plural } from '@/pages/people/shared';
import { IconTile, MoneyChip, minus, num, shortWhen, td, th, type ChipTone } from './shared';

/**
 * Payouts & escrow › Escrow ledger: every naira in and out of escrow, newest first, with the
 * balance after each entry. Built from orders, 6 pm payouts and refunds, so nothing here can be
 * edited; a mistake is fixed where it happened.
 */

const FILTERS: { key: LedgerFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'in', label: 'Money in' },
  { key: 'out', label: 'Money out' },
  { key: 'fees', label: 'Fees' },
];

const KIND: Record<LedgerKind, { text: string; tone: ChipTone }> = {
  payment_in: { text: 'Payment in', tone: 'ok' },
  payout: { text: 'Payout', tone: 'info' },
  refund: { text: 'Refund', tone: 'warn' },
  platform_fee: { text: 'Platform fee', tone: 'violet' },
  delivery_fee: { text: 'Delivery fee', tone: 'violet' },
  seller_charges: { text: 'Seller charges', tone: 'violet' },
};

export function LedgerPage() {
  const [params] = useSearchParams();
  const filter = FILTERS.find(f => f.key === params.get('filter'))?.key ?? 'all';
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [meta, setMeta] = useState<Pick<LedgerData, 'counts' | 'stats'> | null>(null);
  const [exporting, setExporting] = useState(false);
  const rows = usePagedRows(
    page =>
      moneyApi.ledger(filter, page, applied).then(r => {
        setMeta({ counts: r.counts, stats: r.stats });
        return r;
      }),
    `${filter}|${applied}`
  );

  const exportCsv = async () => {
    setExporting(true);
    try {
      const r = await moneyApi.exportLedger(filter, applied);
      const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = r.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      toast.success('Ledger exported', { description: `${plural(r.rows, 'entry', 'entries')} in ${r.filename}.` });
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t export the ledger. Try again.');
    } finally {
      setExporting(false);
    }
  };

  const s = meta?.stats;
  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Escrow ledger" description="Every naira in and out of Gadgets Bidding escrow." path="/escrow-ledger" />
      <h1 className="sr-only">Escrow ledger</h1>
      {s ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard icon="shield" label="In escrow now" value={money(s.in_escrow)} caption={`${plural(s.orders_waiting, 'order', 'orders')} waiting`} />
          <StatCard icon="wallet" label="Money in today" value={money(s.money_in_today)} caption={plural(s.payments_today, 'payment', 'payments')} />
          <StatCard icon="tag" label="Fees earned this month" value={money(s.fees_this_month)} caption="Platform, delivery and seller charges" />
          <StatCard
            icon="bell"
            label="Paystack costs this month"
            value={s.paystack_costs == null ? 'Not recorded' : money(s.paystack_costs)}
            caption="Card and transfer fees aren’t recorded yet"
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
        label="Ledger entries"
        active={filter}
        items={FILTERS.map(f => ({
          ...f,
          to: f.key === 'all' ? '/escrow-ledger' : `/escrow-ledger?filter=${f.key}`,
          count: meta ? meta.counts[f.key] : null,
        }))}
      />

      <SectionCard
        icon={<IconTile icon={List} tint="green" />}
        title="Entries"
        description="Every naira in and out of escrow, newest first. Entries come from orders, payouts and refunds, so they can’t be edited."
        right={
          <Button variant="outline" className={cn(secondary, 'px-4')} disabled={exporting || !meta?.counts[filter]} onClick={exportCsv}>
            {exporting ? 'Exporting…' : 'Export CSV'}
          </Button>
        }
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
            <span className="sr-only">Search order or reference</span>
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate" />
            <Input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search order or reference"
              className="h-10 rounded-[12px] bg-white pl-9 text-[14px] placeholder:text-faint"
            />
          </label>
          <Button type="submit" variant="outline" className={cn(secondary, 'px-4')}>
            Search
          </Button>
        </form>
        <PagedRowsState
          state={rows}
          what="the ledger"
          empty={applied ? `Nothing matches “${applied}”.` : 'No money has moved yet. Entries show here once a buyer pays.'}
        >
          {list => <LedgerTable rows={list} />}
        </PagedRowsState>
      </SectionCard>
    </div>
  );
}

function LedgerTable({ rows }: { rows: LedgerEntry[] }) {
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full min-w-[820px] border-collapse text-left">
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={cn(th, 'pl-6')}>Time</th>
            <th scope="col" className={th}>Entry</th>
            <th scope="col" className={th}>Order</th>
            <th scope="col" className={cn(th, 'text-right')}>In</th>
            <th scope="col" className={cn(th, 'text-right')}>Out</th>
            <th scope="col" className={cn(th, 'pr-6 text-right')}>Balance</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(e => {
            const k = KIND[e.kind];
            const sub = [e.reference, e.detail].filter(Boolean).join(' · ');
            return (
              <tr key={e.id} className="border-b border-line last:border-0">
                <td className={cn(td, 'whitespace-nowrap pl-6 text-[14px] text-ink')}>{shortWhen(e.at)}</td>
                <td className={td}>
                  <MoneyChip tone={k.tone}>{k.text}</MoneyChip>
                  <div className="mt-1 max-w-[300px] truncate text-[13px] text-slate" title={sub}>
                    {e.payout_id && e.kind === 'payout' ? (
                      <Link to={`/payouts/${e.payout_id}`} className="rounded hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand">
                        {sub}
                      </Link>
                    ) : (
                      sub
                    )}
                  </div>
                </td>
                <td className={td}>
                  {e.order_number ? (
                    <Link
                      to={`/orders?search=${encodeURIComponent(e.order_number)}`}
                      className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                    >
                      {e.order_number}
                    </Link>
                  ) : (
                    '—'
                  )}
                  {e.more_orders ? <span className="text-[13px] text-slate"> +{e.more_orders}</span> : null}
                </td>
                <td className={cn(td, num, 'text-[14px] font-medium text-[#2E9E5E]')}>
                  {e.amount > 0 ? `+${money(e.amount)}` : ''}
                </td>
                <td className={cn(td, num, 'text-[14px] font-medium text-[#D9536A]')}>
                  {e.amount < 0 ? minus(money(-e.amount)) : ''}
                </td>
                <td className={cn(td, num, 'pr-6 text-[14px] font-medium text-ink')}>{money(e.balance)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
