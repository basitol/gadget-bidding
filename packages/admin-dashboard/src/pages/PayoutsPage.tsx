import { useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useSearchParams } from 'react-router-dom';
import { Landmark, Search, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi, sellerPayoutsApi } from '@/api';
import { SectionCard } from '@/components/attention';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { usePagedRows } from '@/components/TablePager';
import { PageLoadError, StatCardSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { refreshQueues } from '@/hooks/useQueues';
import { useAccess } from '@/lib/access';
import { compactMoney, money } from '@/lib/format';
import { moneyApi, type PayoutRow, type PayoutTab, type PayoutsSummary } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { LinkButton, LoadingStatus, PagedRowsState, StatCard, plural, rowPrimary, rowSecondary } from '@/pages/people/shared';
import { IconTile, MoneyChip, NeedsDecision, minus, num, runWhen, td, th, useLoad, type ChipTone } from './money/shared';

/**
 * Payouts & escrow › Payouts. Sellers are paid once a day at 6:00 pm Lagos: one payout per seller for
 * the orders that were ready by then. While automatic payouts are off (SELLER_PAYOUTS_LIVE), our team
 * sends each one by hand and marks it paid or failed; "Pay now" is that same step.
 */

const TABS: { key: PayoutTab; label: string }[] = [
  { key: 'due', label: 'Due' },
  { key: 'held', label: 'Held' },
  { key: 'paid', label: 'Paid' },
  { key: 'failed', label: 'Failed' },
  { key: 'refunds', label: 'Refunds' },
];

const DESCRIPTION: Record<PayoutTab, string> = {
  due: 'Money is released after the buyer confirms delivery, or 48 hours after delivery if they don’t reply.',
  held: 'Kept out of the 6 pm run: an open case, our team holding it, or the seller has something to fix.',
  paid: 'Payouts that reached the seller’s bank, newest first.',
  failed: 'Payouts the bank turned down. Their orders go in the next 6 pm run by themselves.',
  refunds: 'The buyer got their money back, so the seller isn’t paid for these orders.',
};

const EMPTY: Record<PayoutTab, string> = {
  due: 'Nothing due. Orders show here once the buyer confirms delivery.',
  held: 'Nothing held back.',
  paid: 'No payouts paid yet.',
  failed: 'No payouts failed.',
  refunds: 'No refunded orders.',
};

const STATUS: Record<PayoutRow['status'], { text: string; tone: ChipTone }> = {
  due: { text: 'Due', tone: 'warn' },
  held: { text: 'Held', tone: 'warn' },
  paid: { text: 'Paid', tone: 'ok' },
  failed: { text: 'Failed', tone: 'danger' },
  refunded: { text: 'Refunded', tone: 'violet' },
};

export function PayoutsPage() {
  const [params] = useSearchParams();
  const tab = TABS.find(t => t.key === params.get('tab'))?.key ?? 'due';
  const [refresh, setRefresh] = useState(0);
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const summary = useLoad(() => moneyApi.payoutsSummary(), `summary:${refresh}`);
  const rows = usePagedRows(page => moneyApi.payouts(tab, page, applied), `${tab}|${applied}`, String(refresh));
  const reload = () => {
    setRefresh(n => n + 1);
    refreshQueues();
  };

  if (summary.error && !summary.data) {
    return (
      <div className="pb-16 pt-1">
        <PageLoadError
          area="PAY"
          title="We couldn’t load payouts"
          reassurance="No money has moved — nothing was paid twice."
          error={summary.error}
          onRetry={summary.retry}
        />
      </div>
    );
  }

  const s = summary.data;
  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Payouts" description="Seller payouts from Gadgets Bidding escrow." path="/payouts" />
      <h1 className="sr-only">Payouts</h1>
      {!s ? <LoadingStatus /> : null}

      <Stats s={s} />

      <TabBar
        label="Payouts"
        active={tab}
        items={TABS.map(t => ({ ...t, to: t.key === 'due' ? '/payouts' : `/payouts?tab=${t.key}`, count: s ? s.counts[t.key] : null }))}
      />

      <SectionCard
        icon={<IconTile icon={Wallet} tint="green" />}
        title="Payouts"
        description={DESCRIPTION[tab]}
          right={tab === 'due' && s ? <PayAllDue s={s} /> : undefined}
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
            <span className="sr-only">Search payouts</span>
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate" />
            <Input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Order GV-…, PO-…, seller"
              className="h-10 rounded-[12px] bg-white pl-9 text-[14px] placeholder:text-faint"
            />
          </label>
          <Button type="submit" variant="outline" className={cn(secondary, 'px-4')}>
            Search
          </Button>
        </form>
        <PagedRowsState state={rows} what="payouts" empty={applied ? `Nothing matches “${applied}”.` : EMPTY[tab]}>
          {list => <PayoutTable rows={list} onDone={reload} />}
        </PagedRowsState>
      </SectionCard>

      {s ? <PaystackCard s={s} /> : null}
    </div>
  );
}

function Stats({ s }: { s: PayoutsSummary | null }) {
  if (!s) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <StatCardSkeleton key={i} />
        ))}
      </div>
    );
  }
  const st = s.stats;
  const due = [
    st.due_to_sellers.payouts ? plural(st.due_to_sellers.payouts, 'payout to send', 'payouts to send') : null,
    st.due_to_sellers.orders ? plural(st.due_to_sellers.orders, 'order for the next run', 'orders for the next run') : null,
  ].filter(Boolean);
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <StatCard
        icon="shield"
        label="Held in escrow"
        value={compactMoney(st.held_in_escrow.amount)}
        caption="Waiting for delivery or inspection"
      />
      <StatCard icon="wallet" label="Due to sellers" value={money(st.due_to_sellers.amount)} caption={due.length ? due.join(' · ') : 'Nothing due'} />
      <StatCard icon="tag" label="Paid this week" value={compactMoney(st.paid_this_week.amount)} caption={plural(st.paid_this_week.payouts, 'payout', 'payouts')} />
      <StatCard
        icon="bell"
        label="Refunded this week"
        value={compactMoney(st.refunded_this_week.amount)}
        caption={plural(st.refunded_this_week.orders, 'order', 'orders')}
      />
    </div>
  );
}

/** Paying every due payout at once isn't something we do today: each one is sent by hand, or by Paystack at 6 pm. */
function PayAllDue({ s }: { s: PayoutsSummary }) {
  const n = s.counts.due;
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <NeedsDecision>{s.automatic ? 'Paystack sends them at 6:00 pm' : 'Each one goes by hand · Needs a decision'}</NeedsDecision>
      <Button disabled className="h-10 rounded-[10px] px-4 text-[14px]">
        Pay all due ({n})
      </Button>
    </div>
  );
}

function PayoutTable({ rows, onDone }: { rows: PayoutRow[]; onDone: () => void }) {
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full min-w-[860px] border-collapse text-left">
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={cn(th, 'pl-6')}>Order</th>
            <th scope="col" className={th}>Seller</th>
            <th scope="col" className={cn(th, 'text-right')}>Sale</th>
            <th scope="col" className={cn(th, 'text-right')}>Platform fee</th>
            <th scope="col" className={cn(th, 'text-right')}>Payout</th>
            <th scope="col" className={th}>Status</th>
            <th scope="col" className={cn(th, 'pr-6 text-right')}>
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <Row key={r.key} r={r} onDone={onDone} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({ r, onDone }: { r: PayoutRow; onDone: () => void }) {
  const { can } = useAccess();
  const manage = can('payouts', 'manage');
  const { prompt, confirm } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const chip = STATUS[r.status];
  const link = r.payout_id ? `/payouts/${r.payout_id}` : r.order_number ? `/orders?search=${encodeURIComponent(r.order_number)}` : null;
  const orderText = r.order_number ?? r.reference ?? 'Payout';

  const payNow = async () => {
    const a = r.account;
    const to = [a?.bank, a?.last4 ? `••••${a.last4}` : null].filter(Boolean).join(' ') || 'their saved account';
    const ref = await prompt('Bank reference', '', {
      title: `Mark ${r.reference} paid?`,
      description: `Send ${money(r.payout)} to ${to}${a?.name ? ` (${a.name})` : ''} from our bank first${
        r.more_orders ? `. It covers ${r.more_orders + 1} orders` : ''
      }. Then enter the bank’s reference for that transfer. The seller is told it’s paid.`,
      placeholder: 'e.g. 000013251127180512345678',
      confirmLabel: 'Mark paid',
      required: true,
    });
    if (!ref?.trim() || !r.payout_id) return;
    setBusy(true);
    try {
      await sellerPayoutsApi.markPaid(r.payout_id, ref);
      toast.success(`${r.reference} marked paid`, { description: 'The seller is told it’s on its way.' });
      onDone();
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t mark it paid. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const setPayout = async (next: 'held' | 'ready') => {
    if (!r.order_id) return;
    if (
      next === 'held' &&
      !(await confirm({
        title: `Hold the payout for ${r.order_number}?`,
        description: 'It stays out of the 6 pm runs until you release it. The seller isn’t told.',
        confirmLabel: 'Hold payout',
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      await adminApi.updateOrder(r.order_id, { payout_status: next });
      toast.success(next === 'held' ? 'Payout held' : 'Released for the next 6 pm run');
      onDone();
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t change the payout. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <tr className="border-b border-line last:border-0">
      <td className={cn(td, 'pl-6')}>
        {link ? (
          <Link
            to={link}
            className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
          >
            {orderText}
          </Link>
        ) : (
          <span className="text-[14px] font-medium text-ink">{orderText}</span>
        )}
        <div className="max-w-[220px] truncate text-[13px] text-slate">
          {[r.title, r.more_orders ? `+${r.more_orders} more` : null].filter(Boolean).join(' · ') || '—'}
          {r.reference && r.order_number ? <span className="text-slate"> · {r.reference}</span> : null}
        </div>
      </td>
      <td className={td}>
        <div className="text-[14px] text-ink">{r.seller?.name ?? '—'}</div>
        {r.seller ? <div className="text-[13px] text-slate">{r.seller.code}</div> : null}
      </td>
      <td className={cn(td, num, 'text-[14px] text-ink')}>{r.sale == null ? '—' : money(r.sale)}</td>
      <td className={cn(td, num, 'text-[14px] text-slate')}>{r.platform_fee == null ? '—' : minus(money(r.platform_fee))}</td>
      <td className={cn(td, num, 'text-[15px] font-medium text-ink')}>{money(r.payout)}</td>
      <td className={td}>
        <MoneyChip tone={chip.tone}>{chip.text}</MoneyChip>
        <div className="mt-1 max-w-[260px] text-[13px] text-slate">{r.why}</div>
      </td>
      <td className={cn(td, 'pr-6 text-right')}>
        {r.can_pay_now && manage ? (
          <Button className={rowPrimary} disabled={busy} onClick={payNow}>
            {busy ? 'Saving…' : 'Pay now'}
          </Button>
        ) : r.can_hold && manage ? (
          <Button variant="outline" className={rowSecondary} disabled={busy} onClick={() => setPayout('held')}>
            Hold
          </Button>
        ) : r.can_release && manage ? (
          <Button variant="outline" className={rowSecondary} disabled={busy} onClick={() => setPayout('ready')}>
            Release
          </Button>
        ) : r.payout_id ? (
          <LinkButton to={`/payouts/${r.payout_id}`} label={`Open payout ${r.reference}`}>
            Open
          </LinkButton>
        ) : null}
      </td>
    </tr>
  );
}

function PaystackCard({ s }: { s: PayoutsSummary }) {
  const mode = s.paystack.mode;
  return (
    <SectionCard
      icon={<IconTile icon={Landmark} tint="green" />}
      title="Paystack transfers"
      description="Payouts go to each seller’s saved business account."
      right={
        <div className="flex flex-wrap justify-end gap-2">
          <MoneyChip tone={mode === 'live' ? 'ok' : mode === 'test' ? 'info' : 'danger'}>
            {mode === 'live' ? 'Live mode' : mode === 'test' ? 'Test mode' : 'Not set up'}
          </MoneyChip>
          <MoneyChip tone={s.automatic ? 'ok' : 'warn'}>{s.automatic ? 'Automatic' : 'Sent by hand'}</MoneyChip>
        </div>
      }
    >
      <dl className="grid gap-5 px-6 py-5 sm:grid-cols-3">
        <div className="min-w-0 sm:border-r sm:border-line sm:pr-5">
          <dt className="text-[14px] text-slate">Paystack balance</dt>
          <dd className="mt-2 text-[16px] font-medium text-ink">Not connected yet</dd>
          <dd className="mt-1 text-[13px] text-slate">We don’t read the balance from Paystack yet</dd>
        </div>
        <div className="min-w-0 sm:border-r sm:border-line sm:pr-5">
          <dt className="text-[14px] text-slate">Next run</dt>
          <dd className="mt-2 text-[19px] font-medium tracking-[-0.01em] text-ink">{runWhen(s.next_run_at)}</dd>
          <dd className="mt-1 text-[13px] text-slate">Every day, Lagos time</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[14px] text-slate">How payouts go</dt>
          <dd className="mt-2 text-[16px] font-medium text-ink">{s.automatic ? 'Paystack transfer' : 'By hand from our bank'}</dd>
          <dd className="mt-1 text-[13px] text-slate">
            {s.automatic ? 'Each payout settles when the bank answers' : 'Send each payout, then mark it paid with the bank reference'}
          </dd>
        </div>
      </dl>
    </SectionCard>
  );
}
