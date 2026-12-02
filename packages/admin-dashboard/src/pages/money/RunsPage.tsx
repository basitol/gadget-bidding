import { Check, Clock, Wallet, Zap } from 'lucide-react';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { redOutline } from '@/components/SellerApplicationPanel';
import { TablePager, usePageOf } from '@/components/TablePager';
import { PageLoadError, RowsSkeleton } from '@/components/states';
import { Button } from '@/components/ui/button';
import { money } from '@/lib/format';
import { moneyApi, type Runs } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, EmptyRows, Fact, LoadingStatus, PersonHeader, primary } from '@/pages/people/shared';
import { IconTile, MoneyChip, NeedsDecision, hourWords, num, runWhen, shortWhen, td, th, useLoad } from './shared';

/**
 * Payouts & escrow › Payout runs. The run makes itself every day at 6:00 pm Lagos (no approval
 * step today); this page shows who the next one would pay as things stand, who's left out and why,
 * and how recent runs went.
 */

export function RunsPage() {
  const state = useLoad(() => moneyApi.runs(), 'runs');
  const r = state.data;
  if (!r) {
    if (state.error) {
      return (
        <div className="pb-16 pt-1">
          <PageLoadError area="PAY" title="We couldn’t load payout runs" reassurance="No money has moved." error={state.error} onRetry={state.retry} />
        </div>
      );
    }
    return (
      <>
        <LoadingStatus />
        <DetailSkeleton />
      </>
    );
  }
  const today = runWhen(r.next_run_at).startsWith('Today');
  const time = hourWords(r.run_hour);
  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Payout runs" description="The daily 6 pm seller payout run." path="/payout-runs" />
      <PersonHeader
        chips={
          <>
            <MoneyChip tone="info">Scheduled</MoneyChip>
            <MoneyChip tone="neutral">Runs by itself · no approval step</MoneyChip>
          </>
        }
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <NeedsDecision>Two-person approval isn’t set up · Needs a decision</NeedsDecision>
            <Button variant="outline" disabled className={redOutline}>
              Send back
            </Button>
            <Button disabled className={primary}>
              Approve and send
            </Button>
          </div>
        }
        tile={<IconTile icon={Zap} tint="green" size="lg" />}
        name={`${today ? 'Today' : 'Tomorrow'}’s ${time} run`}
        sub={
          r.automatic
            ? `Makes itself at ${time} Lagos and Paystack sends each payout.`
            : `Makes itself at ${time} Lagos. Our team then sends each payout by hand and marks it paid.`
        }
        facts={
          <>
            <Fact k="Payouts">
              {r.preview.included} of {r.preview.sellers}
            </Fact>
            <Fact k="Total">{money(r.preview.total)}</Fact>
            <Fact k="Paystack balance">
              <span className="text-[16px] text-slate">Not connected</span>
            </Fact>
            <Fact k="Charges coming off">{money(r.preview.charges)}</Fact>
            <Fact k="Left out">{r.preview.left_out}</Fact>
          </>
        }
      />
      <InRun r={r} />
      <Recent r={r} />
    </div>
  );
}

function InRun({ r }: { r: Runs }) {
  const pager = usePageOf(r.preview.rows, 10);
  return (
    <SectionCard
      icon={<IconTile icon={Wallet} tint="green" />}
      title="Payouts in this run"
      description="Who the next run pays, as things stand now. Flagged sellers are left out until they fix it."
    >
      {!pager.rows ? (
        <RowsSkeleton rows={4} />
      ) : pager.rows.length === 0 ? (
        <EmptyRows>Nothing is due for the next run yet. Orders join once the buyer confirms delivery.</EmptyRows>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left">
            <thead>
              <tr className="border-b border-line">
                <th scope="col" className={cn(th, 'w-12 pl-6')}>
                  <span className="sr-only">In this run</span>
                </th>
                <th scope="col" className={th}>Seller</th>
                <th scope="col" className={th}>Orders</th>
                <th scope="col" className={cn(th, 'text-right')}>Amount</th>
                <th scope="col" className={th}>Bank</th>
                <th scope="col" className={cn(th, 'pr-6')}>Checks</th>
              </tr>
            </thead>
            <tbody>
              {pager.rows.map(row => (
                <tr key={row.seller.id} className={cn('border-b border-line last:border-0', !row.check.ok && 'text-slate')}>
                  <td className={cn(td, 'pl-6')}>
                    {/* Read-only: shows whether the run takes this seller. Keeping one back is Hold on the Payouts tab. */}
                    <span
                      role="img"
                      aria-label={row.check.ok ? 'In this run' : 'Left out'}
                      className={cn(
                        'grid size-5 place-items-center rounded-[6px] border',
                        row.check.ok ? 'border-blue-brand bg-blue-brand text-white' : 'border-line bg-white'
                      )}
                    >
                      {row.check.ok ? <Check className="size-3.5" strokeWidth={3} /> : null}
                    </span>
                  </td>
                  <td className={td}>
                    <div className={cn('text-[14px] font-medium', row.check.ok ? 'text-ink' : 'text-slate')}>{row.seller.name}</div>
                    <div className="text-[13px] text-slate">{row.seller.code}</div>
                  </td>
                  <td className={cn(td, 'text-[14px]')}>
                    {row.orders.length} order{row.orders.length === 1 ? '' : 's'} · {row.orders[0]?.order_number}
                    {row.orders.length > 1 ? ` +${row.orders.length - 1}` : ''}
                  </td>
                  <td className={cn(td, num)}>
                    <div className={cn('text-[15px] font-medium', row.check.ok ? 'text-ink' : 'text-slate')}>{money(row.amount)}</div>
                    {row.charges ? <div className="text-[13px] text-slate">after {money(row.charges)} charges</div> : null}
                  </td>
                  <td className={cn(td, 'text-[14px]')}>{row.bank ? `${row.bank} ••••${row.last4 ?? ''}` : 'No account'}</td>
                  <td className={cn(td, 'pr-6')}>
                    <MoneyChip tone={row.check.ok ? 'ok' : 'warn'}>{row.check.label}</MoneyChip>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="px-6 pb-4">
        <TablePager pager={pager} />
      </div>
    </SectionCard>
  );
}

function Recent({ r }: { r: Runs }) {
  const pager = usePageOf(r.recent, 10);
  return (
    <SectionCard
      icon={<IconTile icon={Clock} tint="blue" />}
      title="Recent runs"
      description={`Runs go out every day at ${hourWords(r.run_hour)}, Lagos time.`}
    >
      {!pager.rows?.length ? (
        <EmptyRows>No runs yet. The first one makes itself at the next {hourWords(r.run_hour)}.</EmptyRows>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left">
            <thead>
              <tr className="border-b border-line">
                <th scope="col" className={cn(th, 'pl-6')}>Run</th>
                <th scope="col" className={th}>Payouts</th>
                <th scope="col" className={cn(th, 'text-right')}>Total</th>
                <th scope="col" className={th}>Sent by</th>
                <th scope="col" className={cn(th, 'pr-6')}>Result</th>
              </tr>
            </thead>
            <tbody>
              {pager.rows.map(run => (
                <tr key={run.slot} className="border-b border-line last:border-0">
                  <td className={cn(td, 'pl-6 text-[14px] font-medium text-ink')}>{shortWhen(run.slot)}</td>
                  <td className={cn(td, 'text-[14px]')}>
                    {run.payouts} payout{run.payouts === 1 ? '' : 's'}
                  </td>
                  <td className={cn(td, num, 'text-[14px] font-medium')}>{money(run.total)}</td>
                  <td className={cn(td, 'text-[14px]')}>{run.sent_by.length ? run.sent_by.join(' + ') : '—'}</td>
                  <td className={cn(td, 'pr-6')}>
                    {run.failed ? (
                      <MoneyChip tone="danger">{run.failed} failed</MoneyChip>
                    ) : run.sending ? (
                      <MoneyChip tone="warn">{run.sending} to send</MoneyChip>
                    ) : (
                      <MoneyChip tone="ok">Sent</MoneyChip>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="px-6 pb-4">
        <TablePager pager={pager} />
      </div>
    </SectionCard>
  );
}
