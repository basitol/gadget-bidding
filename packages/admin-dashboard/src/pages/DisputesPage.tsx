import { useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Navigate, useSearchParams } from 'react-router-dom';
import { Briefcase, Scale } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi, type ReviewQueueSummary } from '@/api';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Seo } from '@/components/Seo';
import { DueChip, TargetSummary } from '@/components/reviewTargets';
import { usePagedRows } from '@/components/TablePager';
import { Button } from '@/components/ui/button';
import { refreshQueues } from '@/hooks/useQueues';
import { useAccess } from '@/lib/access';
import { ago, money } from '@/lib/format';
import { caseApi, type CaseRow, type CaseTab } from '@/lib/caseApi';
import { cn } from '@/lib/utils';
import { Card, ItemThumb, ToneChip, errText, useLoad } from '@/pages/hub/shared';
import { LinkButton, PagedRowsState, primary, rowSecondary, td, th } from '@/pages/people/shared';
import { EvidenceTiles, evidenceTiles } from './DisputeCasePage';

/**
 * /disputes — the cases (design: Disputes): Open (waiting for our decision), Waiting on seller
 * (inside their 48 hours) and Resolved, with a preview of the selected case and the quick actions.
 * Old links (/disputes?case=<id>) open the case page.
 */
export function DisputesPage() {
  const [params] = useSearchParams();
  const legacy = params.get('case');
  if (legacy) return <Navigate to={`/disputes/${encodeURIComponent(legacy)}`} replace />;
  return <DisputesDesk />;
}

const TABS: { key: CaseTab; label: string }[] = [
  { key: 'open', label: 'Open' },
  { key: 'waiting', label: 'Waiting on seller' },
  { key: 'resolved', label: 'Resolved' },
];

function DisputesDesk() {
  const [params] = useSearchParams();
  const tab = (TABS.find(t => t.key === params.get('tab'))?.key ?? 'open') as CaseTab;
  const [counts, setCounts] = useState<Record<CaseTab, number> | null>(null);
  /** Cases in review against the 48-hour decision target. */
  const [target, setTarget] = useState<ReviewQueueSummary | null>(null);
  const [now, setNow] = useState(Date.now());
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const rows = usePagedRows<CaseRow>(
    page =>
      caseApi.queue(tab, page, 10).then(r => {
        setCounts(r.counts);
        setTarget(r.review_target ?? null);
        setNow(Date.now());
        return r;
      }),
    tab,
    String(refresh)
  );
  const current = selected && rows.rows?.some(r => r.id === selected) ? selected : rows.rows?.[0]?.id ?? null;
  const changed = () => {
    setRefresh(x => x + 1);
    refreshQueues();
  };

  return (
    <div className="flex flex-col gap-5 pb-16">
      <Seo title="Disputes" path="/disputes" noindex />
      <TabBar
        label="Cases"
        active={tab}
        items={TABS.map(t => ({ ...t, count: counts ? counts[t.key] : null, to: t.key === 'open' ? '/disputes' : `/disputes?tab=${t.key}` }))}
      />

      <Card
        icon={<Briefcase className="size-5 text-[#D9536A]" aria-hidden />}
        tint="bg-[#FDF0F2]"
        title="Cases"
        description="Buyer reports on delivered orders. Money stays in escrow until you decide."
        right={<TargetSummary summary={target} />}
      >
        <PagedRowsState
          state={rows}
          what="the cases"
          empty={
            tab === 'open'
              ? 'No cases waiting for a decision.'
              : tab === 'waiting'
                ? 'No cases waiting on a seller’s reply.'
                : 'No resolved cases yet.'
          }
        >
          {list => (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-line">
                    <th scope="col" className={cn(th, 'pl-6')}>Case</th>
                    <th scope="col" className={th}>Item</th>
                    <th scope="col" className={th}>Reason</th>
                    <th scope="col" className={th}>Opened</th>
                    {tab === 'resolved' ? null : (
                      <th scope="col" className={th}>
                        Decide by
                      </th>
                    )}
                    <th scope="col" className={th}>Status</th>
                    <th scope="col" className={cn(th, 'pr-6 text-right')}>
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map(r => {
                    const on = r.id === current;
                    return (
                      <tr key={r.id} className={cn('border-b border-line last:border-0', on && 'bg-blue-tint/40')}>
                        <td className={cn(td, 'whitespace-nowrap pl-6')}>
                          <div className="text-[15px] font-medium text-ink">{r.case_number}</div>
                          <div className="text-[13px] text-slate">{r.order_number ?? '—'}</div>
                        </td>
                        <td className={cn(td, 'max-w-[250px]')}>
                          <div className="flex min-w-0 items-center gap-3">
                            <ItemThumb src={r.item.image} alt="" size={40} />
                            <div className="min-w-0">
                              <div className="truncate text-[15px] font-medium text-ink">{r.item.title}</div>
                              <div className="truncate text-[13px] text-slate">
                                {r.seller ?? 'Seller'} → {r.buyer ?? 'Buyer'}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className={cn(td, 'max-w-[240px]')}>
                          <div className="text-[14px] text-ink">{r.reason}</div>
                          <div className="truncate text-[13px] text-slate" title={r.description}>
                            {r.description}
                          </div>
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-[14px] text-ink')}>{ago(r.opened_at)}</td>
                        {tab === 'resolved' ? null : (
                          <td className={cn(td, 'whitespace-nowrap')}>
                            {r.review ? <DueChip timing={r.review} now={now} /> : <span className="text-[14px] text-slate">—</span>}
                          </td>
                        )}
                        <td className={td}>
                          <ToneChip tone={r.chip.tone}>{r.chip.label}</ToneChip>
                        </td>
                        <td className={cn(td, 'pr-6 text-right')}>
                          {on ? (
                            <Button variant="outline" className={cn(rowSecondary, 'bg-fill text-hint')} disabled>
                              Viewing
                            </Button>
                          ) : (
                            <Button variant="outline" className={rowSecondary} onClick={() => setSelected(r.id)}>
                              Open case
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PagedRowsState>
      </Card>

      {current ? <CasePreview key={current} id={current} onChanged={changed} /> : null}
    </div>
  );
}

/** The selected case: who, how much is held, what the hub found, the evidence, and the quick actions. */
function CasePreview({ id, onChanged }: { id: string; onChanged: () => void }) {
  const desk = useLoad(() => caseApi.desk(id), id);
  const { prompt } = useConfirmDialog();
  const { can } = useAccess();
  const [busy, setBusy] = useState<string | null>(null);
  const c = desk.data;
  if (!c) {
    return (
      <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90 px-6 py-6 text-[14px] text-slate" aria-busy={!desk.error}>
        {desk.error ? errText(desk.error) : 'Loading the case…'}
      </section>
    );
  }
  const d = c.desk;
  const hubLines = [
    ...c.hub_findings.map(r => `${r.label}: ${r.value}`),
    ...(d.hub_check?.note ? d.hub_check.note.split(/(?<=[.!?])\s+|\n+/).filter(Boolean) : []),
    ...(d.listing.condition ? [`Listing said ${d.listing.condition}${d.listing.battery_health != null ? ` · battery ${d.listing.battery_health}%` : ''}`] : []),
  ].slice(0, 5);

  const act = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(ok);
      desk.reload();
      onChanged();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const decide = async (outcome: 'refund' | 'not_upheld') => {
    const findings = await prompt('What our team found', '', {
      title: outcome === 'refund' ? `Refund the buyer on ${c.case_number}?` : `Release ${c.case_number} to the seller?`,
      description:
        outcome === 'refund'
          ? `The buyer sends the item back to the hub, then gets ${money(c.order.total_amount)} back in full. The buyer and seller see what you write.`
          : 'The buyer keeps the item and the seller is paid in the next payout run. The buyer and seller see what you write.',
      placeholder: 'Hub re-test matched the listing: battery 88% on our tester.',
      confirmLabel: outcome === 'refund' ? 'Refund the buyer' : 'Release to seller',
      required: true,
    });
    if (!findings) return;
    if (findings.trim().length < 10) {
      toast.error('Write what you found (10 characters or more).');
      return;
    }
    await act(outcome, () => adminApi.decideDispute(c.id, outcome, findings.trim()), outcome === 'refund' ? 'Refund decided' : 'Released to the seller');
  };
  const askSeller = async () => {
    const body = await prompt('Message to the seller', `Please give your side on case ${c.case_number}, with any photos, within 48 hours.`, {
      title: 'Ask the seller to respond',
      description: 'Only the seller sees this message.',
      confirmLabel: 'Send to seller',
      required: true,
    });
    if (!body?.trim()) return;
    await act('ask', () => caseApi.message(c.id, body.trim(), 'seller'), 'Sent to the seller');
  };

  const canDecide = c.in_review && can('disputes', 'manage');
  return (
    <Card
      icon={<Scale className="size-5 text-[#DB7A2E]" aria-hidden />}
      tint="bg-[#FFF6EE]"
      title={`Case ${c.case_number} · ${c.order.gadget?.title ?? d.order.title}`}
      description={`${d.reason} · opened ${ago(d.opened_at)}`}
      right={
        <>
          <ToneChip tone={d.chip.tone}>{d.chip.label}</ToneChip>
          <LinkButton to={`/disputes/${c.id}`} className="h-10">
            Open full case
          </LinkButton>
        </>
      }
    >
      <dl className="grid grid-cols-2 gap-5 px-6 py-5 lg:grid-cols-4">
        {[
          ['Buyer', d.buyer?.name ?? '—'],
          ['Seller', d.seller?.name ?? '—'],
          ['Held in escrow', d.held != null ? money(d.held) : 'Not held'],
          ['Order', d.order.order_number],
        ].map(([k, v]) => (
          <div key={k} className="min-w-0 lg:border-l lg:border-line lg:pl-5 lg:first:border-l-0 lg:first:pl-0">
            <dt className="text-[14px] text-slate">{k}</dt>
            <dd className="mt-1.5 truncate text-[19px] font-medium tracking-[-0.01em] text-ink tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-4 px-6 pb-5 lg:grid-cols-2">
        <div className="rounded-[18px] border border-line p-4">
          <h3 className="text-[15px] font-medium text-ink">Hub findings</h3>
          {hubLines.length ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {hubLines.map((l, i) => (
                <li key={i} className="flex gap-2 text-[14px] text-ink">
                  <span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-[#DB7A2E]" />
                  {l}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-[14px] text-slate">Nothing from the hub yet.</p>
          )}
        </div>
        <div className="rounded-[18px] border border-line p-4">
          <h3 className="mb-3 text-[15px] font-medium text-ink">Evidence</h3>
          <EvidenceTiles tiles={evidenceTiles(c).slice(0, 4)} size="sm" />
        </div>
      </div>
      {canDecide ? (
        <div className="flex flex-wrap justify-end gap-2 border-t border-line px-6 py-4">
          <Button variant="outline" className={cn(secondary, 'px-4')} disabled={!!busy} onClick={askSeller}>
            Ask seller to respond
          </Button>
          <Button className={primary} disabled={!!busy} onClick={() => decide('not_upheld')}>
            Release to seller
          </Button>
          <Button variant="outline" className={cn(redOutline, 'px-4')} disabled={!!busy} onClick={() => decide('refund')}>
            Refund buyer
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
