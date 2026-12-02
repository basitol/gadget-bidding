import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Clock, Landmark, Package, ShieldAlert, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, sellerPayoutsApi } from '@/api';
import { SectionCard } from '@/components/attention';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Seo } from '@/components/Seo';
import { Note, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { Button } from '@/components/ui/button';
import { refreshQueues } from '@/hooks/useQueues';
import { useAccess } from '@/lib/access';
import { money } from '@/lib/format';
import { moneyApi, type PayoutDetail } from '@/lib/moneyApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, Fact, LoadingStatus, PersonHeader, primary } from '@/pages/people/shared';
import { IconTile, Kv, KvList, MoneyChip, NeedsDecision, Timeline, minus, num, runWhen, td, th, useLoad, type ChipTone } from './shared';

/** Payouts & escrow › Payout PO-…: one 6 pm payout, its orders, what happened, where it went. */

const STATUS: Record<PayoutDetail['status'], { text: string; tone: ChipTone; tint: 'green' | 'amber' | 'red' }> = {
  sending: { text: 'To send', tone: 'warn', tint: 'amber' },
  paid: { text: 'Paid', tone: 'ok', tint: 'green' },
  failed: { text: 'Failed', tone: 'danger', tint: 'red' },
};

export function PayoutDetailPage() {
  const { id = '' } = useParams();
  const [refresh, setRefresh] = useState(0);
  const state = useLoad(() => moneyApi.payout(id), `${id}:${refresh}`);
  const p = state.data;
  usePageCrumb(p ? `Payout ${p.reference}` : null);

  if (!p) {
    if (state.error) {
      const missing = state.error instanceof ApiError && state.error.status === 404;
      return (
        <div className="pb-16 pt-1">
          <PageLoadError
            area="PAY"
            title={missing ? 'We couldn’t find this payout' : 'We couldn’t load this payout'}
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

  const st = STATUS[p.status];
  const reload = () => {
    setRefresh(n => n + 1);
    refreshQueues();
  };

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title={`Payout ${p.reference}`} description="One seller payout from Gadgets Bidding escrow." path={`/payouts/${p.id}`} />
      <PersonHeader
        chips={
          <>
            <MoneyChip tone={st.tone}>{st.text}</MoneyChip>
            <MoneyChip tone="violet">Seller · {p.seller.code}</MoneyChip>
            <MoneyChip tone="neutral">{p.with_paystack ? 'Paystack transfer' : 'Sent by hand'}</MoneyChip>
          </>
        }
        actions={<Actions p={p} onDone={reload} />}
        tile={<IconTile icon={Wallet} tint={st.tint} size="lg" />}
        name={`${money(p.amount)} to ${p.seller.name}`}
        sub={`${p.reference} · ${p.order_count} order${p.order_count === 1 ? '' : 's'} · ${p.run}`}
        facts={
          <>
            <Fact k="Sales">{p.orders.length ? money(p.totals.sales) : '—'}</Fact>
            <Fact k="Platform fees">{p.orders.length ? minus(money(p.totals.platform_fees)) : '—'}</Fact>
            <Fact k="Charges taken">
              {p.status === 'failed' ? <span className="text-[16px] text-slate">None, it failed</span> : p.totals.charges ? minus(money(p.totals.charges)) : money(0)}
            </Fact>
            <Fact k={p.status === 'paid' ? 'Paid to seller' : 'To the seller'}>{money(p.totals.paid_to_seller)}</Fact>
            <Fact k="Status">
              <MoneyChip tone={st.tone}>{st.text}</MoneyChip>
            </Fact>
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<IconTile icon={Package} tint="blue" />}
            title="Orders in this payout"
            description="Each order’s fee comes off before the seller is paid."
          >
            {p.orders.length ? (
              <div className="relative overflow-x-auto">
                <table className="w-full min-w-[480px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line">
                      <th scope="col" className={cn(th, 'pl-6')}>Order</th>
                      <th scope="col" className={cn(th, 'text-right')}>Sale</th>
                      <th scope="col" className={cn(th, 'text-right')}>Platform fee</th>
                      <th scope="col" className={cn(th, 'pr-6 text-right')}>To seller</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.orders.map(o => (
                      <tr key={o.id} className="border-b border-line last:border-0">
                        <td className={cn(td, 'pl-6')}>
                          <Link
                            to={`/orders?search=${encodeURIComponent(o.order_number)}`}
                            className="rounded text-[14px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                          >
                            {o.order_number}
                          </Link>
                          <div className="text-[13px] text-slate">{o.title ?? 'Gadget'}</div>
                        </td>
                        <td className={cn(td, num, 'text-[14px]')}>{money(o.sale)}</td>
                        <td className={cn(td, num, 'text-[14px] text-slate')}>{minus(money(o.platform_fee))}</td>
                        <td className={cn(td, num, 'pr-6 text-[14px] font-medium')}>{money(o.to_seller)}</td>
                      </tr>
                    ))}
                    {p.charges.map(c => (
                      <tr key={c.id} className="border-b border-line last:border-0">
                        <td className={cn(td, 'pl-6 text-[14px] text-ink')} colSpan={3}>
                          {c.reason}
                          {c.order_number ? <span className="text-slate"> · {c.order_number}</span> : null}
                        </td>
                        <td className={cn(td, num, 'pr-6 text-[14px] text-slate')}>{minus(money(c.amount))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="px-6 py-6 text-[14px] text-slate">
                {p.status === 'failed'
                  ? p.order_count === 1
                    ? 'Its order went back to Due when it failed, so it goes in the next 6 pm run.'
                    : `Its ${p.order_count} orders went back to Due when it failed, so they go in the next 6 pm run.`
                  : 'No orders on this payout.'}
              </p>
            )}
            {p.orders_from_audit ? (
              <p className="border-t border-line px-6 py-3 text-[13px] text-slate">
                From the audit log: these orders were in it when it was marked failed. They’re back in Due now.
              </p>
            ) : null}
          </SectionCard>

          <SectionCard icon={<IconTile icon={Clock} tint="blue" />} title="What happened" description="Every step, newest last.">
            <Timeline steps={p.timeline} />
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<IconTile icon={Landmark} tint="green" />}
            title="Transfer details"
            description={p.with_paystack ? 'From Paystack to the seller’s saved business account.' : 'Sent by our team to the seller’s saved business account.'}
          >
            <KvList>
              <Kv k="Bank">{p.transfer.bank ?? '—'}</Kv>
              <Kv k="Account">
                {[p.transfer.account_name, p.transfer.account_last4 ? `••••${p.transfer.account_last4}` : null].filter(Boolean).join(' · ') || '—'}
              </Kv>
              <Kv k="Name check">
                {p.transfer.name_check === 'matches' ? (
                  <MoneyChip tone="ok">Matches business name</MoneyChip>
                ) : p.transfer.name_check === 'differs' ? (
                  <MoneyChip tone="danger">Doesn’t match</MoneyChip>
                ) : (
                  <span className="text-slate">No business name to check</span>
                )}
              </Kv>
              {p.transfer.transfer_code ? <Kv k="Transfer code">{p.transfer.transfer_code}</Kv> : null}
              {p.transfer.bank_reference ? <Kv k="Bank reference">{p.transfer.bank_reference}</Kv> : null}
              <Kv k="Our reference">{p.transfer.reference}</Kv>
              <Kv k="Paystack fees">
                <span className="font-normal text-slate">Not recorded yet</span>
              </Kv>
            </KvList>
          </SectionCard>

          {p.status === 'failed' ? (
            <SectionCard icon={<IconTile icon={ShieldAlert} tint="amber" />} title="Why it failed" description={p.with_paystack ? 'From the bank, through Paystack.' : 'As our team recorded it.'}>
              <div className="px-6 py-5">
                <Note tone="warn" title={p.failure_reason || 'The bank didn’t accept it.'}>
                  Its orders went back to Due. They go in the next run ({runWhen(p.next_run_at).toLowerCase()}) if the seller can be paid then. Its charges come off a later payout.
                </Note>
              </div>
            </SectionCard>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Actions({ p, onDone }: { p: PayoutDetail; onDone: () => void }) {
  const { can } = useAccess();
  const manage = can('payouts', 'manage');
  const { prompt } = useConfirmDialog();
  const [busy, setBusy] = useState<'paid' | 'failed' | 'email' | null>(null);
  if (!manage) return null;

  const to = [p.transfer.bank, p.transfer.account_last4 ? `••••${p.transfer.account_last4}` : null].filter(Boolean).join(' ') || 'their saved account';

  const markPaid = async () => {
    const ref = await prompt('Bank reference', '', {
      title: `Mark ${p.reference} paid?`,
      description: `Send ${money(p.amount)} to ${to}${p.transfer.account_name ? ` (${p.transfer.account_name})` : ''} from our bank first. Then enter the bank’s reference for that transfer. The seller is told it’s paid.`,
      placeholder: 'e.g. 000013251127180512345678',
      confirmLabel: 'Mark paid',
      required: true,
    });
    if (!ref?.trim()) return;
    setBusy('paid');
    try {
      await sellerPayoutsApi.markPaid(p.id, ref);
      toast.success(`${p.reference} marked paid`, { description: 'The seller is told it’s on its way.' });
      onDone();
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t mark it paid. Try again.');
    } finally {
      setBusy(null);
    }
  };

  const markFailed = async () => {
    const reason = await prompt('What happened', '', {
      title: `Mark ${p.reference} as failed?`,
      description: 'Its orders go back to Due and go out in the next 6 pm run. The seller is told it didn’t go through.',
      placeholder: 'e.g. The bank turned the account down',
      confirmLabel: 'Mark failed',
      required: true,
    });
    if (!reason?.trim()) return;
    setBusy('failed');
    try {
      await sellerPayoutsApi.markFailed(p.id, reason);
      toast.success(`${p.reference} marked failed`, { description: 'Its orders go in the next 6 pm run.' });
      onDone();
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t mark it failed. Try again.');
    } finally {
      setBusy(null);
    }
  };

  const emailReceipt = async () => {
    setBusy('email');
    try {
      const r = await moneyApi.emailStatement(p.id);
      toast.success('Statement sent', { description: `It went to ${r.sent_to}.` });
    } catch (err: any) {
      toast.error(err.message || 'Couldn’t send the statement. Try again.');
    } finally {
      setBusy(null);
    }
  };

  if (p.status === 'sending') {
    if (!p.can_mark) {
      return <span className="text-[13px] text-slate">Paystack is sending it. It updates by itself when the bank answers.</span>;
    }
    return (
      <>
        <Button variant="outline" className={redOutline} disabled={!!busy} onClick={markFailed}>
          {busy === 'failed' ? 'Saving…' : 'Mark failed'}
        </Button>
        <Button className={primary} disabled={!!busy} onClick={markPaid}>
          {busy === 'paid' ? 'Saving…' : 'Mark paid'}
        </Button>
      </>
    );
  }
  if (p.status === 'paid') {
    return (
      <Button variant="outline" className={cn(secondary, 'px-4')} disabled={!!busy || !p.seller.email} onClick={emailReceipt} title={p.seller.email ? undefined : 'This seller has no email address'}>
        {busy === 'email' ? 'Sending…' : 'Email receipt'}
      </Button>
    );
  }
  // Failed: its orders are already back in Due and go out again at the next 6 pm run by themselves.
  const subject = encodeURIComponent(`Your payout ${p.reference} didn’t go through`);
  const body = encodeURIComponent(
    `Hello,\n\nWe couldn’t send your payout ${p.reference} (${money(p.amount)}) to ${to}.${
      p.failure_reason ? ` The bank said: ${p.failure_reason}.` : ''
    }\n\nPlease check your payout account in the seller app. We’ll try again at the next 6:00 pm payout.\n\nGadgets Bidding`
  );
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <NeedsDecision>Goes again at the next 6:00 pm run</NeedsDecision>
      <Button disabled className={primary}>
        Send again
      </Button>
      {p.seller.email ? (
        <a
          href={`mailto:${p.seller.email}?subject=${subject}&body=${body}`}
          className="inline-flex h-10 items-center rounded-[10px] border border-line bg-white px-4 text-[14px] font-medium text-ink transition-colors duration-150 hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
        >
          Ask seller to fix bank
        </a>
      ) : null}
    </div>
  );
}
