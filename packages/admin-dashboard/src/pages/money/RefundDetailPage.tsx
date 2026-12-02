import { Link, useParams } from 'react-router-dom';
import { Briefcase, Clock, RotateCcw, Scale, ShieldCheck } from 'lucide-react';
import { ApiError } from '@/api';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { Note } from '@/components/SellerApplicationPanel';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { money } from '@/lib/format';
import { moneyApi } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, Fact, LinkButton, LoadingStatus, PersonHeader } from '@/pages/people/shared';
import { IconTile, Kv, KvList, MoneyChip, NeedsDecision, REFUND_STATUS, Timeline, shortWhen, useLoad } from './shared';

/** Payouts & escrow › Refunds › RF-…: how much, which way, who pays, what happened. */

export function RefundDetailPage() {
  const { key = '' } = useParams();
  const state = useLoad(() => moneyApi.refund(key), key);
  const r = state.data;
  usePageCrumb(r ? r.code : null);

  if (!r) {
    if (state.error) {
      const missing = state.error instanceof ApiError && (state.error.status === 404 || state.error.status === 400);
      return (
        <div className="pb-16 pt-1">
          <PageLoadError
            area="PAY"
            title={missing ? 'We couldn’t find this refund' : 'We couldn’t load this refund'}
            reassurance="No money has moved."
            error={state.error}
            onRetry={state.retry}
          />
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

  const chip = REFUND_STATUS[r.status];
  const sub = [r.code, r.order ? `order ${r.order.number}` : null, r.case ? `case ${r.case.number}` : null].filter(Boolean).join(' · ');
  const extra = r.kind === 'extra_payment';

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title={`Refund ${r.code}`} description="One refund to a buyer." path={`/refunds/${r.key}`} />
      <PersonHeader
        chips={
          <>
            <MoneyChip tone={chip.tone}>{chip.text}</MoneyChip>
            <MoneyChip tone="neutral">{extra ? 'Extra payment' : 'Full refund'}</MoneyChip>
            <MoneyChip tone="neutral">No approval step</MoneyChip>
          </>
        }
        actions={
          r.case ? (
            <LinkButton to={`/disputes?case=${encodeURIComponent(r.case.id)}`} className="h-10 px-4">
              Open case {r.case.number}
            </LinkButton>
          ) : null
        }
        tile={<IconTile icon={RotateCcw} tint="violet" size="lg" />}
        name={`${money(r.amount)} refund to ${r.buyer?.name ?? 'the buyer'}`}
        sub={sub}
        note={
          r.status === 'waiting' ? (
            <Note tone="warn" title="Waiting for the item">
              The refund goes by itself as soon as the hub marks the item received on the case.
            </Note>
          ) : r.status === 'processing' ? (
            <Note tone="info" title="Being sent">
              The refund was started{r.refund.reference ? ` (${r.refund.reference})` : ''}. Check it in Paystack before trying again.
            </Note>
          ) : r.error ? (
            <Note tone="danger" title="The refund didn’t start">
              {r.error}. Refund it in the Paystack dashboard, then tell the buyer.
            </Note>
          ) : undefined
        }
        facts={
          <>
            <Fact k="Buyer paid">{r.payment ? money(r.payment.amount) : '—'}</Fact>
            <Fact k="Refund">{money(r.amount)}</Fact>
            <Fact k="Method">
              <span className="truncate">{r.destination === 'wallet' ? 'Wallet' : r.method ?? '—'}</span>
            </Fact>
            <Fact k="Asked by">
              <span className="truncate">{r.asked_by}</span>
            </Fact>
            <Fact k="Status">
              <MoneyChip tone={chip.tone}>{chip.text}</MoneyChip>
            </Fact>
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<IconTile icon={Scale} tint="violet" />}
            title="How much to refund"
            description={extra ? 'The whole payment goes back: it was never used for an order.' : 'The whole payment goes back to the buyer.'}
          >
            <div className="grid gap-3 px-6 pt-5 sm:grid-cols-2">
              <div aria-current="true" className="rounded-[12px] border-2 border-blue-brand bg-blue-tint px-4 py-3">
                <div className="text-[14px] font-medium text-ink">Full refund</div>
                <div className="text-[13px] text-slate">{money(r.amount)}</div>
              </div>
              <div aria-disabled className="rounded-[12px] border border-line bg-white px-4 py-3 opacity-70">
                <div className="text-[14px] font-medium text-slate">Part refund</div>
                <div className="text-[13px]">
                  <NeedsDecision>Not built · Needs a decision</NeedsDecision>
                </div>
              </div>
            </div>
            <KvList className="mt-2">
              <Kv k="Back to buyer" strong>
                {money(r.split.back_to_buyer)}
              </Kv>
              {extra ? (
                <Kv k="From the unused payment">{money(r.split.unused_payment)}</Kv>
              ) : (
                <>
                  <Kv k="From the seller’s payout">{money(r.split.from_seller_payout)}</Kv>
                  <Kv k="From our platform fee">{money(r.split.from_fee)}</Kv>
                  {r.split.from_delivery ? <Kv k="From the delivery fee">{money(r.split.from_delivery)}</Kv> : null}
                </>
              )}
            </KvList>
          </SectionCard>

          <SectionCard icon={<IconTile icon={Clock} tint="blue" />} title="What happens" description="Every step, newest last.">
            <Timeline steps={r.timeline} />
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<IconTile icon={Briefcase} tint="blue" />}
            title={extra ? 'The payment' : 'The order'}
            description={
              r.destination === 'wallet' ? 'The buyer paid from their wallet, so it goes back there.' : 'The buyer paid through Paystack.'
            }
          >
            <KvList>
              {r.order ? (
                <Kv k="Order">
                  <Link
                    to={`/orders?search=${encodeURIComponent(r.order.number)}`}
                    className="rounded text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                  >
                    {r.order.number}
                  </Link>
                  {r.order_detail?.title ? <span className="font-normal text-slate"> · {r.order_detail.title}</span> : null}
                </Kv>
              ) : null}
              <Kv k="Buyer">{r.buyer?.name ?? '—'}</Kv>
              {r.seller ? (
                <Kv k="Seller">
                  {r.seller.name} · {r.seller.code}
                </Kv>
              ) : null}
              <Kv k="Paid">
                {r.payment ? money(r.payment.amount) : '—'}
                {r.payment?.method ? <span className="font-normal text-slate"> · {r.payment.method}</span> : null}
              </Kv>
              {r.payment?.reference && r.payment.reference !== 'Wallet' ? <Kv k="Paystack reference">{r.payment.reference}</Kv> : null}
              <Kv k="Paid on">{shortWhen(r.payment?.paid_at)}</Kv>
              {r.refund.reference ? <Kv k="Refund reference">{r.refund.reference}</Kv> : null}
              {r.case_detail ? <Kv k="Case">{`${r.case_detail.number} · ${r.case_detail.type}`}</Kv> : null}
            </KvList>
          </SectionCard>

          <SectionCard
            icon={<IconTile icon={ShieldCheck} tint="amber" />}
            title="Who pays"
            description={
              extra
                ? 'Nobody: this payment never reached an order.'
                : 'The seller’s payout for this order is stopped, so the refund comes out of money still in escrow.'
            }
          >
            {extra ? null : (
              <KvList>
                <Kv k="Seller payout stopped">{money(r.split.from_seller_payout)}</Kv>
                <Kv k="Our fee on this order">{money(r.split.from_fee)}</Kv>
                {r.item ? <Kv k="Item">{r.item}</Kv> : null}
              </KvList>
            )}
            <p className={cn('px-6 py-4 text-[13px] text-slate', !extra && 'border-t border-line')}>
              Paystack’s own fees on card payments aren’t recorded here yet.
            </p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
