import { Link, useSearchParams } from 'react-router-dom';
import { Flag, List, Scale } from 'lucide-react';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { PageLoadError } from '@/components/states';
import { Button } from '@/components/ui/button';
import { money } from '@/lib/format';
import { moneyApi, type Tally } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, Fact, LoadingStatus, PersonHeader } from '@/pages/people/shared';
import { IconTile, Kv, KvList, MoneyChip, NeedsDecision, useLoad } from './shared';

/**
 * Payouts & escrow › Reconciliation: Paystack's daily settlement next to our ledger. We don't read
 * Paystack's settlements yet, so this shows our side of each day honestly and what's needed to match.
 */

const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

const tally = (t: Tally) => (t.count ? `${t.count} · ${money(t.amount)}` : '—');

export function ReconciliationPage() {
  const [params, setParams] = useSearchParams();
  const day = params.get('day') ?? undefined;
  const state = useLoad(() => moneyApi.reconciliation(day), day ?? 'today');
  const r = state.data;
  if (!r) {
    if (state.error) {
      return (
        <div className="pb-16 pt-1">
          <PageLoadError area="PAY" title="We couldn’t load reconciliation" reassurance="Nothing was changed." error={state.error} onRetry={state.retry} />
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
  const o = r.ours;
  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Reconciliation" description="Paystack settlements against our escrow ledger." path="/reconciliation" />
      <nav aria-label="Days" className="flex flex-wrap gap-2">
        {r.days.map(d => {
          const on = d === r.day;
          return (
            <button
              key={d}
              type="button"
              aria-pressed={on}
              onClick={() => setParams(d === r.days[r.days.length - 1] ? {} : { day: d })}
              className={cn(
                'flex h-9 items-center gap-2 rounded-[10px] bg-white px-3.5 text-[14px] font-medium text-ink transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
                on ? 'ring-2 ring-blue-brand' : 'ring-1 ring-line hover:bg-fill'
              )}
            >
              {dayLabel(d)}
              <span aria-hidden className="size-2 rounded-full bg-faint" />
            </button>
          );
        })}
        <span className="self-center text-[13px] text-slate">Grey: not checked against Paystack</span>
      </nav>

      <PersonHeader
        chips={<MoneyChip tone="warn">Not connected yet</MoneyChip>}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <NeedsDecision>Needs Paystack settlements</NeedsDecision>
            <Button variant="outline" disabled className="h-10 rounded-[10px] px-4 text-[14px]">
              Close the day
            </Button>
          </div>
        }
        tile={<IconTile icon={Scale} tint="teal" size="lg" />}
        name={`${dayLabel(r.day)} · Paystack settlement vs our ledger`}
        sub="We don’t read Paystack’s settlements yet, so nothing can be matched. Our side of the day is below."
        facts={
          <>
            <Fact k="Paystack settled">
              <span className="text-[16px] text-slate">Not connected</span>
            </Fact>
            <Fact k="Our ledger (Paystack)">{money(o.through_paystack.amount)}</Fact>
            <Fact k="Difference">—</Fact>
            <Fact k="Matched">—</Fact>
          </>
        }
      />

      <SectionCard
        icon={<IconTile icon={Flag} tint="amber" />}
        title="Doesn’t match"
        description="Each one needs a decision before the day can be closed."
      >
        <div className="px-6 py-5">
          <p className="text-[14px] text-ink">Nothing can be checked until Paystack’s settlements are connected. What it needs:</p>
          <ul className="mt-2 list-disc pl-5 text-[14px] text-slate">
            {r.needs.map(n => (
              <li key={n} className="mt-1">
                {n}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[13px] text-slate">
            Fixes for a mismatch (a refund, a chargeback case) stay manual: no action starts from this page.
          </p>
        </div>
      </SectionCard>

      <SectionCard
        icon={<IconTile icon={List} tint="green" />}
        title="Our ledger"
        description={`What our escrow ledger recorded on ${dayLabel(r.day)} (Lagos time).`}
        right={
          <Link to="/escrow-ledger" className="text-[14px] font-medium text-blue-press hover:underline">
            Open the ledger
          </Link>
        }
      >
        <KvList>
          <Kv k="Card payments">{tally(o.payments.card)}</Kv>
          <Kv k="Bank transfers">{tally(o.payments.bank_transfer)}</Kv>
          <Kv k="USSD">{tally(o.payments.ussd)}</Kv>
          {o.payments.other.count ? <Kv k="Paystack, method not recorded">{tally(o.payments.other)}</Kv> : null}
          <Kv k="Wallet (not settled by Paystack)">{tally(o.payments.wallet)}</Kv>
          <Kv k="Payouts sent">{tally(o.payouts)}</Kv>
          <Kv k="Refunds">{tally(o.refunds)}</Kv>
          <Kv k="Fees kept">{tally(o.fees)}</Kv>
        </KvList>
      </SectionCard>
    </div>
  );
}
