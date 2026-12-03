import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, ClipboardList, Clock, Hash, Receipt, Truck } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi } from '@/api';
import { Note, Row, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Seo } from '@/components/Seo';
import { Icon3d } from '@/components/shell/Icon3d';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { refreshQueues } from '@/hooks/useQueues';
import { formatAddress, friendlyTime, money } from '@/lib/format';
import { hubApi, type HubOrder } from '@/lib/hubApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, LinkButton, primary, td, th } from '@/pages/people/shared';
import { Card, InfoCard, ItemThumb, ToneChip, dayOnly, errText, shortWhen, useLoad } from './shared';

/**
 * /backoffice/orders/:id — one order at the hub (design: Inspection hub › GV-20972): who's who,
 * the money, and the 7-point check row by row (what the listing said, pass or fail). Passing lets it
 * leave the hub; a failed check goes to the seller to choose (collect, a rider to their shop, or one
 * second check) and the buyer is refunded once they do (DECISIONS › Orders, hub and delivery).
 */

type Tab = 'overview' | 'inspection' | 'charges';

const FULFILMENT_LABEL: Record<string, string> = {
  processing: 'Paid · waiting to reach the hub',
  sent_to_backoffice: 'On its way to the hub',
  received_by_backoffice: 'Checked in at the hub',
  shipped: 'Left the hub',
  delivered: 'Delivered',
  cancelled: 'Closed',
};
const PAYMENT_LABEL: Record<string, string> = { paid: 'Paid', refunded: 'Refunded to the buyer', pending: 'Order placed' };
const CHARGE_TONE: Record<string, 'warn' | 'ok' | 'neutral'> = { pending: 'warn', applied: 'ok', waived: 'neutral' };
const CHARGE_LABEL: Record<string, string> = { pending: 'Next payout', applied: 'Taken', waived: 'Waived' };

export function HubOrderPage() {
  const { id = '' } = useParams();
  const order = useLoad(() => hubApi.order(id), id);
  const o = order.data;
  usePageCrumb(o?.order_number ?? null);
  const [tab, setTab] = useState<Tab | null>(null);
  const current: Tab = tab ?? (o?.can_inspect ? 'inspection' : 'overview');

  if (order.error && !o) {
    return <PageLoadError area="ORD" title="We couldn’t load this order" error={order.error} onRetry={order.reload} />;
  }
  if (!o) return <DetailSkeleton />;

  const inspectionChip = !o.inspection
    ? { tone: 'warn' as const, text: o.hub.second_check_pending ? 'Second check' : 'Pending' }
    : o.inspection.all_passed
      ? { tone: 'ok' as const, text: 'Passed' }
      : o.hub.second_check_pending
        ? { tone: 'warn' as const, text: 'Second check' }
        : { tone: 'danger' as const, text: 'Failed' };
  const paymentChip =
    o.payment.status === 'refunded'
      ? { tone: 'violet' as const, text: 'Refunded' }
      : o.money.payout_status === 'paid'
        ? { tone: 'ok' as const, text: 'Paid out' }
        : o.payment.in_escrow
          ? { tone: 'info' as const, text: 'In escrow' }
          : { tone: 'neutral' as const, text: 'Not paid' };

  return (
    <div className="flex flex-col gap-5 pb-16">
      <Seo title={`Order ${o.order_number}`} path={`/backoffice/orders/${o.id}`} noindex />

      <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90 px-6 py-6">
        <LinkButton to="/backoffice/queue" className="gap-2">
          <ArrowLeft className="size-4" aria-hidden />
          Back to Inspection hub
        </LinkButton>
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <span className="inline-flex h-[30px] items-center gap-1 rounded-[9px] px-1 text-[13px] font-medium text-slate">
            <Hash className="size-3.5 text-blue-brand" aria-hidden />
            Order {o.order_number}
          </span>
          <ToneChip tone={o.stage.tone}>{o.stage.label}</ToneChip>
          {o.case?.open ? (
            <Link to={`/disputes/${o.case.id}`} className="rounded-[9px] focus-visible:outline-2 focus-visible:outline-blue-brand">
              <ToneChip tone="danger">Case {o.case.case_number} open</ToneChip>
            </Link>
          ) : null}
          {o.shelf ? <ToneChip tone="neutral">Shelf {o.shelf}</ToneChip> : null}
        </div>
        <div className="mt-4 flex min-w-0 items-center gap-5">
          <ItemThumb src={o.item?.image} alt={o.item?.title ?? 'Item'} size={80} />
          <div className="min-w-0">
            <h1 className="truncate text-[30px] font-medium leading-tight tracking-[-0.02em] text-ink">{o.item?.title ?? 'Gadget'}</h1>
            <p className="mt-1 truncate text-[16px] text-slate">
              Auction order · {o.seller?.name ?? 'Seller'} → {o.buyer?.name ?? 'Buyer'}
            </p>
          </div>
        </div>
      </section>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <InfoCard icon="tag" label="Order ID" value={o.order_number} caption={`Placed ${shortWhen(o.created_at)}`} />
        <InfoCard
          icon="gavel"
          label="Winning bid"
          value={money(o.sale.item_price)}
          caption={`${o.sale.bids} ${o.sale.bids === 1 ? 'bid' : 'bids'}${o.money.delivery_fee ? ` · ${money(o.money.delivery_fee)} delivery on top` : ''}`}
        />
        <InfoCard icon="store" label="Seller" value={o.seller?.name ?? '—'} caption={[o.seller?.code, o.seller?.shop].filter(Boolean).join(' · ') || '—'} />
        <InfoCard
          icon="idcard"
          label="Buyer"
          value={o.buyer?.name ?? '—'}
          caption={o.delivery.method === 'pickup' ? 'Collects at the hub' : o.buyer?.city ?? 'Delivery'}
        />
        <InfoCard
          icon="wallet"
          label="Payment"
          value={o.payment.method ?? (o.payment.gateway === 'paystack' ? 'Paystack' : '—')}
          chip={<ToneChip tone={paymentChip.tone}>{paymentChip.text}</ToneChip>}
          caption={
            o.payment.status === 'refunded'
              ? 'The buyer got their money back'
              : o.money.payout_status === 'paid'
                ? `Paid to the seller ${dayOnly(o.money.payout_paid_at)}`
                : 'Held until the buyer confirms'
          }
        />
        <InfoCard
          icon="box"
          label="Inspection"
          value="Hub check"
          chip={<ToneChip tone={inspectionChip.tone}>{inspectionChip.text}</ToneChip>}
          caption={
            o.inspection
              ? `${o.inspection.passed} of ${o.inspection.total} passed · ${shortWhen(o.inspection.at)}`
              : `${o.checklist.length} checks before delivery`
          }
        />
      </div>

      <TabBar
        label="Order"
        items={[
          { key: 'overview' as Tab, label: 'Overview' },
          { key: 'inspection' as Tab, label: 'Inspection' },
          { key: 'charges' as Tab, label: 'Charges' },
        ]}
        active={current}
        onSelect={setTab}
      />

      {current === 'inspection' ? (
        <InspectionTab order={o} onSaved={order.reload} />
      ) : current === 'charges' ? (
        <ChargesTab order={o} />
      ) : (
        <OverviewTab order={o} onChanged={order.reload} />
      )}
    </div>
  );
}

/* ---------------- Inspection ---------------- */

function InspectionTab({ order: o, onSaved }: { order: HubOrder; onSaved: () => void }) {
  const recorded = o.inspection;
  const [editing, setEditing] = useState(!recorded);
  const [results, setResults] = useState<Record<string, boolean | undefined>>(() =>
    Object.fromEntries((recorded?.checks ?? []).map(c => [c.key, c.passed]))
  );
  const [note, setNote] = useState(recorded && !recorded.all_passed ? recorded.note ?? '' : '');
  const [busy, setBusy] = useState(false);
  const noteId = useId();
  useEffect(() => setEditing(!recorded), [recorded]);

  const answered = o.checklist.filter(c => results[c.key] !== undefined).length;
  const allAnswered = answered === o.checklist.length;
  const allPass = allAnswered && o.checklist.every(c => results[c.key] === true);
  const anyFail = o.checklist.some(c => results[c.key] === false);
  const pickup = o.delivery.method === 'pickup';
  const blocked = !o.can_inspect
    ? o.case?.open
      ? `On hold while case ${o.case.case_number} is open.`
      : o.payment.status === 'refunded'
        ? 'The buyer was refunded; this item goes back to the seller.'
        : o.hub.returned_at
          ? 'This item is back with the seller.'
          : ['processing', 'sent_to_backoffice', 'pending'].includes(statusOf(o))
            ? 'It isn’t at the hub yet. Check it in at the counter first.'
            : 'It has already left the hub.'
    : null;

  const save = async (pass: boolean) => {
    setBusy(true);
    try {
      const res = await adminApi.recordInspection(o.id, {
        checks: Object.fromEntries(o.checklist.map(c => [c.key, results[c.key] === true])),
        note: note.trim() || undefined,
      });
      if (pass && pickup) {
        // Passed and it's a hub pickup: tell the buyer it's ready to collect.
        await adminApi.updateOrder(o.id, { fulfillment_status: 'shipped' });
        toast.success('Passed. The buyer can collect it now.');
      } else if (pass) {
        toast.success('Passed. It’s in Riders & deliveries, waiting for a rider.');
      } else {
        toast.success(res.message || 'Failed check saved. The seller chooses what happens next.');
      }
      setEditing(false);
      onSaved();
      refreshQueues();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const show = editing && !blocked;
  return (
    <Card
      icon={<Icon3d name="box" size={26} />}
      tint="bg-[#FFF6EE]"
      title={
        <>
          Inspection checklist
          <span className="font-normal text-hint">
            {' '}
            · {show ? answered : recorded?.passed ?? 0} of {o.checklist.length} {show ? 'checked' : 'passed'}
          </span>
        </>
      }
      right={
        recorded && !show && !blocked ? (
          <Button variant="outline" className={cn(secondary, 'px-3.5')} onClick={() => setEditing(true)}>
            Check it again
          </Button>
        ) : null
      }
    >
      {blocked ? (
        <div className="px-6 pt-4">
          <Note tone="warn" title={blocked} />
        </div>
      ) : null}
      {o.hub.second_check_pending ? (
        <div className="px-6 pt-4">
          <Note tone="info" title="The seller asked for a second check">
            Ask a senior inspector to check it again, then record the result here.
          </Note>
        </div>
      ) : null}

      {/* Fits any width without scrolling sideways: the text columns wrap, and below 640 px what the
          listing says moves under the check's name. */}
      <div>
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className={cn(th, 'pl-6')}>Check</th>
              <th scope="col" className={cn(th, 'hidden sm:table-cell')}>Listing says</th>
              <th scope="col" className={cn(th, 'w-px whitespace-nowrap pr-6 text-right')}>Result</th>
            </tr>
          </thead>
          <tbody>
            {o.checklist.map(c => {
              const value = show ? results[c.key] : recorded?.checks.find(x => x.key === c.key)?.passed;
              return (
                <tr key={c.key} className="border-b border-line last:border-0">
                  <td className={cn(td, 'pl-6 text-[15px] text-ink [overflow-wrap:anywhere] sm:w-[38%]')}>
                    {c.label}
                    <span className="mt-0.5 block text-[14px] text-slate sm:hidden">
                      <span className="sr-only">Listing says: </span>
                      {c.listing_says}
                    </span>
                  </td>
                  <td className={cn(td, 'hidden text-[15px] text-slate [overflow-wrap:anywhere] sm:table-cell')}>{c.listing_says}</td>
                  <td className={cn(td, 'w-px whitespace-nowrap pr-6')}>
                    {show ? (
                      <div className="flex justify-end gap-2" role="radiogroup" aria-label={c.label}>
                        <ResultButton on={value === true} tone="ok" onClick={() => setResults(r => ({ ...r, [c.key]: true }))}>
                          Pass
                        </ResultButton>
                        <ResultButton on={value === false} tone="danger" onClick={() => setResults(r => ({ ...r, [c.key]: false }))}>
                          Fail
                        </ResultButton>
                      </div>
                    ) : (
                      <div className="flex justify-end">
                        {value === undefined ? (
                          <span className="text-[14px] text-hint">Not checked</span>
                        ) : (
                          <ToneChip tone={value ? 'ok' : 'danger'}>{value ? 'Passed' : 'Failed'}</ToneChip>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {show ? (
        <div className="flex flex-col gap-3 border-t border-line px-6 py-5">
          {anyFail ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor={noteId}>What didn’t pass (the seller sees this)</Label>
              <Textarea
                id={noteId}
                value={note}
                maxLength={500}
                onChange={e => setNote(e.target.value)}
                placeholder="Hairline crack on the top-left of the screen."
                className="min-h-[76px] rounded-[12px]"
              />
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {recorded ? (
              <Button variant="ghost" className="h-10 rounded-[10px] px-3.5 text-[14px]" disabled={busy} onClick={() => setEditing(false)}>
                Keep the last result
              </Button>
            ) : null}
            <Button
              variant="outline"
              className={cn(redOutline, 'px-4')}
              disabled={busy || !allAnswered || !anyFail || !note.trim()}
              onClick={() => save(false)}
            >
              Record failed check
            </Button>
            <Button className={primary} disabled={busy || !allPass} onClick={() => save(true)}>
              {busy ? 'Saving…' : pickup ? 'Pass · ready for pickup' : 'Pass · send to buyer'}
            </Button>
          </div>
          <p className="text-right text-[13px] text-slate">
            {!allAnswered
              ? `Mark each check pass or fail (${o.checklist.length - answered} left).`
              : anyFail && !note.trim()
                ? 'Say what didn’t pass, then record it.'
                : anyFail
                  ? 'The seller then chooses: collect it, a rider to their shop, or one second check. The buyer is refunded once they choose.'
                  : pickup
                    ? 'The buyer is told it’s ready to collect at the hub.'
                    : 'It goes to Riders & deliveries for a rider and a window.'}
          </p>
        </div>
      ) : recorded ? (
        <div className="flex flex-col gap-2 border-t border-line px-6 py-5">
          {recorded.note ? <p className="text-[14px] text-ink">“{recorded.note}”</p> : null}
          <p className="text-[13px] text-slate">
            Checked{recorded.by ? ` by ${recorded.by}` : ''} · {friendlyTime(recorded.at)}
          </p>
          {!recorded.all_passed ? <FailedNext order={o} /> : null}
        </div>
      ) : null}
    </Card>
  );
}

const statusOf = (o: HubOrder) => o.fulfillment_status ?? 'pending';

function ResultButton({ on, tone, onClick, children }: { on: boolean; tone: 'ok' | 'danger'; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={cn(
        'h-9 min-w-14 rounded-[10px] border px-3 text-[14px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
        on
          ? tone === 'ok'
            ? 'border-transparent bg-[#EEF9F2] text-[#2E9E5E]'
            : 'border-transparent bg-[#FDF0F2] text-[#D9536A]'
          : 'border-line bg-white text-ink hover:bg-fill'
      )}
    >
      {children}
    </button>
  );
}

/** After a failed check: what the seller chose and what's left for the hub. */
function FailedNext({ order: o }: { order: HubOrder }) {
  const h = o.hub;
  if (h.returned_at) return <Note tone="ok" title={`Back with the seller ${dayOnly(h.returned_at)}`} />;
  if (h.second_check_pending) return null;
  if (o.payment.status !== 'refunded') {
    return (
      <Note tone="warn" title="Waiting for the seller to choose">
        Collect it, a rider to their shop{h.second_check_at ? '' : ', or one second check'}. The buyer is refunded once they choose collect or rider.
      </Note>
    );
  }
  return h.failed_choice === 'deliver' ? (
    <Note tone="info" title="Rider to the seller’s shop">
      The buyer was refunded. Give the return a rider in{' '}
      <Link to="/backoffice/riders" className="font-medium text-blue-press hover:underline">
        Riders & deliveries
      </Link>
      .
    </Note>
  ) : (
    <Note tone="info" title={`Seller collects · code ${h.collect_code}`}>
      The buyer was refunded.{h.collect_by ? ` Free to collect until ${dayOnly(h.collect_by)}.` : ''} Hand it over at the counter (Collection).
    </Note>
  );
}

/* ---------------- Overview ---------------- */

function OverviewTab({ order: o, onChanged }: { order: HubOrder; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      onChanged();
      refreshQueues();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const status = statusOf(o);
  const pickup = o.delivery.method === 'pickup';
  const passed = !!o.inspection?.all_passed;

  // The one thing to do next, if the hub has something to do.
  let next: ReactNode = null;
  if (o.payment.status === 'paid' && ['processing', 'sent_to_backoffice'].includes(status)) {
    next = (
      <LinkButton to={`/backoffice?code=${encodeURIComponent(o.order_number)}`}>Check it in at the counter</LinkButton>
    );
  } else if (o.payment.status === 'paid' && status === 'received_by_backoffice' && passed && pickup) {
    next = (
      <Button className={primary} disabled={busy} onClick={() => act(() => adminApi.updateOrder(o.id, { fulfillment_status: 'shipped' }), 'The buyer can collect it now')}>
        Ready for pickup
      </Button>
    );
  } else if (o.payment.status === 'paid' && status === 'received_by_backoffice' && passed) {
    next = <LinkButton to="/backoffice/riders">Give it a rider</LinkButton>;
  } else if (o.payment.status === 'paid' && status === 'shipped' && pickup) {
    next = (
      <LinkButton to={`/backoffice?mode=collection&code=${encodeURIComponent(o.order_number)}`}>Hand over at the counter</LinkButton>
    );
  } else if (o.payment.status === 'refunded' && !o.hub.returned_at && o.hub.failed_choice === 'collect' && o.hub.collect_code) {
    next = (
      <LinkButton to={`/backoffice?mode=collection&code=${encodeURIComponent(o.hub.collect_code)}`}>Hand back at the counter</LinkButton>
    );
  }

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[3fr_2fr]">
      <div className="flex flex-col gap-5">
        <Card icon={<Truck className="size-5 text-[#3E6AF0]" aria-hidden />} tint="bg-blue-tint" title="Getting it here" description={hubLine(o)} right={next}>
          <dl className="px-6 py-2">
            {o.hub.rider ? (
              <>
                <Row k="Rider pickup">{o.hub.rider.label}</Row>
                <Row k="From">{o.hub.rider.address}</Row>
                <Row k="Ask for">{o.hub.rider.contact}</Row>
              </>
            ) : null}
            <Row k="Seller ticked">{o.hub.checklist_at ? `Before you go list · ${shortWhen(o.hub.checklist_at)}` : 'Not yet'}</Row>
            <Row k={pickup ? 'Buyer collects' : 'Deliver to'}>
              {pickup ? (
                'At the hub'
              ) : o.delivery.address ? (
                <span className="whitespace-pre-line">{formatAddress(o.delivery.address)}</span>
              ) : (
                <ToneChip tone="danger">No delivery address</ToneChip>
              )}
            </Row>
            {o.delivery.tracking_number ? <Row k="Tracking">{o.delivery.tracking_number}</Row> : null}
          </dl>
        </Card>

        <Card
          icon={<ClipboardList className="size-5 text-[#7C68E8]" aria-hidden />}
          tint="bg-[#F5F2FF]"
          title="Who can drop off and collect"
          description="The owner and their store staff. Check ID and their code at the counter."
        >
          <dl className="px-6 py-2">
            <Row k="Owner">{o.seller ? `${o.seller.owner_name} · ${o.seller.name}` : '—'}</Row>
            {o.staff.map(st => (
              <Row key={st.id} k="Staff">
                {st.name} · {st.phone} · {st.id_type ?? 'ID type not given'}
                <span className="text-slate"> · {st.code ? `code ${st.code}` : 'no code yet'}</span>
              </Row>
            ))}
            {!o.staff.length ? <Row k="Staff">None added</Row> : null}
          </dl>
        </Card>

        <Card icon={<Icon3d name="idcard" size={26} />} title="At the counter" description="Who handed it over or took it, and that their ID was checked.">
          {o.handovers.length ? (
            <ul className="px-6 py-2">
              {o.handovers.map(h => (
                <li key={h.id} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line py-3 text-[14px] last:border-0">
                  <span className="text-ink">
                    {h.kind === 'dropoff' ? 'Dropped off by' : 'Collected by'} {h.person_name}
                    <span className="text-slate"> · {ROLE_LABEL[h.person_role]}{h.id_checked ? ' · ID checked' : ''}</span>
                  </span>
                  <span className="text-[13px] text-slate">
                    {shortWhen(h.at)}
                    {h.by ? ` · ${h.by}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-6 py-5 text-[14px] text-slate">Nothing recorded at the counter yet.</p>
          )}
        </Card>
      </div>

      <div className="flex flex-col gap-5">
        <ShelfCard order={o} onSaved={onChanged} />
        <Card icon={<Clock className="size-5 text-slate" aria-hidden />} title="Timeline" description="Every step so far.">
          <ol className="px-6 py-4">
            {o.events.map((e, i) => (
              <li key={`${e.kind}-${e.status}-${e.at}-${i}`} className="relative flex gap-3 pb-4 last:pb-0">
                <span aria-hidden className="mt-1.5 size-2.5 shrink-0 rounded-full bg-[#2E9E5E]" />
                <div className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3">
                  <span className="text-[14px] text-ink">
                    {e.kind === 'payment' ? PAYMENT_LABEL[e.status] ?? e.status : FULFILMENT_LABEL[e.status] ?? e.status}
                  </span>
                  <span className="text-[13px] text-slate">{shortWhen(e.at)}</span>
                </div>
              </li>
            ))}
            {!o.events.length ? <li className="text-[14px] text-slate">No steps recorded yet.</li> : null}
          </ol>
        </Card>
        {o.jobs.length ? (
          <Card icon={<Icon3d name="truck" size={26} />} title="Rider jobs">
            <dl className="px-6 py-2">
              {o.jobs.map(j => (
                <Row key={j.kind} k={j.number}>
                  {JOB_LABEL[j.kind]} · {j.rider?.name ?? 'no rider yet'}
                  {j.window ? ` · ${j.window.label}` : ''} · <span className="text-slate">{JOB_STATUS[j.status]}</span>
                </Row>
              ))}
            </dl>
          </Card>
        ) : null}
        {o.case ? (
          <Note tone={o.case.open ? 'danger' : 'info'} title={`Case ${o.case.case_number} · ${o.case.open ? 'open' : 'decided'}`}>
            <Link to={`/disputes/${o.case.id}`} className="font-medium text-blue-press hover:underline">
              Open the case
            </Link>
          </Note>
        ) : null}
      </div>
    </div>
  );
}

const ROLE_LABEL: Record<string, string> = { owner: 'owner', staff: 'store staff', buyer: 'buyer', rider: 'our rider' };
const JOB_LABEL: Record<string, string> = { pickup: 'Pickup to the hub', delivery: 'Delivery to the buyer', return: 'Back to the seller' };
const JOB_STATUS: Record<string, string> = { needs_rider: 'needs a rider', assigned: 'rider assigned', out: 'with the rider', done: 'done' };

const hubLine = (o: HubOrder) =>
  o.hub.method === 'rider'
    ? 'The seller booked our rider to collect it from their shop.'
    : o.hub.method === 'dropoff'
      ? `The seller drops it off with the code ${o.order_number}.`
      : 'The seller hasn’t chosen drop-off or a rider yet.';

function ShelfCard({ order: o, onSaved }: { order: HubOrder; onSaved: () => void }) {
  const [value, setValue] = useState(o.shelf ?? '');
  const [saving, setSaving] = useState(false);
  const id = useId();
  useEffect(() => setValue(o.shelf ?? ''), [o.shelf]);
  const changed = value.trim() !== (o.shelf ?? '');
  return (
    <Card icon={<Icon3d name="box" size={26} />} title="Shelf" description="Where it sits at the hub.">
      <form
        className="flex items-end gap-2 px-6 py-5"
        onSubmit={async e => {
          e.preventDefault();
          setSaving(true);
          try {
            await hubApi.setShelf(o.id, value.trim());
            toast.success(value.trim() ? `Shelf ${value.trim()}` : 'Shelf cleared');
            onSaved();
          } catch (err) {
            toast.error(errText(err));
          } finally {
            setSaving(false);
          }
        }}
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor={id} className="text-[14px] font-normal text-slate">
            Shelf code
          </Label>
          <Input
            id={id}
            value={value}
            onChange={e => setValue(e.target.value.toUpperCase().slice(0, 12))}
            placeholder="A-03"
            className="h-10 w-32 rounded-[12px] border-line bg-white"
          />
        </div>
        <Button type="submit" variant="outline" className={cn(secondary, 'px-3.5')} disabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </form>
    </Card>
  );
}

/* ---------------- Charges ---------------- */

function ChargesTab({ order: o }: { order: HubOrder }) {
  const rows = useMemo(
    () => [
      { k: 'Buyer paid', v: money(o.money.buyer_paid) },
      ...(o.money.delivery_fee ? [{ k: 'Delivery fee (ours)', v: money(o.money.delivery_fee) }] : []),
      { k: 'Our fee', v: money(o.money.platform_fee) },
      { k: 'Seller gets', v: money(o.money.seller_payout) },
      ...(o.payment.reference ? [{ k: 'Payment reference', v: o.payment.reference }] : []),
    ],
    [o]
  );
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[2fr_3fr]">
      <Card icon={<Icon3d name="wallet" size={26} />} title="Money on this order" description="Held in escrow until the buyer confirms.">
        <dl className="px-6 py-2">
          {rows.map(r => (
            <Row key={r.k} k={r.k}>
              <span className="tabular-nums">{r.v}</span>
            </Row>
          ))}
        </dl>
      </Card>
      <Card
        icon={<Receipt className="size-5 text-[#DB7A2E]" aria-hidden />}
        tint="bg-[#FFF6EE]"
        title="Charges to the seller"
        description="Taken off their next payout, whole, oldest first."
      >
        {o.charges.length ? (
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line">
                <th scope="col" className={cn(th, 'pl-6')}>Charge</th>
                <th scope="col" className={cn(th, 'text-right')}>Amount</th>
                <th scope="col" className={cn(th, 'pr-6')}>Status</th>
              </tr>
            </thead>
            <tbody>
              {o.charges.map(c => (
                <tr key={c.id} className="border-b border-line last:border-0">
                  <td className={cn(td, 'pl-6')}>
                    <div className="text-[14px] text-ink">{c.reason}</div>
                    <div className="text-[13px] text-slate">{shortWhen(c.created_at)}</div>
                  </td>
                  <td className={cn(td, 'text-right text-[14px] font-medium tabular-nums text-ink')}>{money(c.amount)}</td>
                  <td className={cn(td, 'pr-6')}>
                    <ToneChip tone={CHARGE_TONE[c.status] ?? 'neutral'}>{CHARGE_LABEL[c.status] ?? c.status}</ToneChip>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="px-6 py-5 text-[14px] text-slate">No charges on this order.</p>
        )}
      </Card>
    </div>
  );
}
