import { useEffect, useId, useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck, Users } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError } from '@/api';
import { Note, initialsOf } from '@/components/SellerApplicationPanel';
import { Seo } from '@/components/Seo';
import { Icon3d } from '@/components/shell/Icon3d';
import { usePageCrumb } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { refreshQueues, useQueues } from '@/hooks/useQueues';
import { hubApi, type CounterMatch, type CounterMode, type CounterPerson } from '@/lib/hubApi';
import { TINTS } from '@/lib/nav';
import { cn } from '@/lib/utils';
import { primary } from '@/pages/people/shared';
import { Card, HubNav, ItemThumb, ToneChip, dayOnly } from './shared';

/**
 * /backoffice — Check in / out at the hub counter (design: Hub & riders › Check in / out).
 * 1. Find the order by its code. 2. Pick who's at the counter from the order's list. 3. Tick the
 * three ID checks, then accept the item (it's checked in) or hand it over (collected).
 * Old links (/backoffice?order=<id>) open that order's page.
 */
export function HubIndex() {
  const [params] = useSearchParams();
  const order = params.get('order');
  if (order) return <Navigate to={`/backoffice/orders/${encodeURIComponent(order)}`} replace />;
  return <CheckInOutPage />;
}

const MODES: { key: CounterMode; label: string }[] = [
  { key: 'dropoff', label: 'Drop-off' },
  { key: 'collection', label: 'Collection' },
];

const CHIP_TINT: Record<CounterPerson['role'], 'violet' | 'ok' | 'info'> = { owner: 'violet', staff: 'ok', buyer: 'info', rider: 'info' };

/** How our codes look (order numbers are GB-<time>-<4>; the collection code swaps GB for CL). */
const EXAMPLE = { order: 'GB-MX60KXGQ-EBF7', collect: 'CL-MX60KXGQ-EBF7' };

function CheckInOutPage() {
  usePageCrumb('Check in / out');
  const [params, setParams] = useSearchParams();
  const mode: CounterMode = params.get('mode') === 'collection' ? 'collection' : 'dropoff';
  const [code, setCode] = useState(params.get('code') ?? '');
  const [match, setMatch] = useState<CounterMatch | null>(null);
  const [finding, setFinding] = useState(false);
  const [findError, setFindError] = useState<{ text: string; caseId?: string } | null>(null);
  const [person, setPerson] = useState<string | null>(null);
  const [ticks, setTicks] = useState([false, false, false]);
  const [shelf, setShelf] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const codeId = useId();
  const codeHelpId = useId();
  const shelfId = useId();
  const { counts } = useQueues();
  const lateChecks = counts?.overdue?.inspection_hub ?? 0;
  const hubHours = counts?.targets?.hub;

  const reset = () => {
    setMatch(null);
    setPerson(null);
    setTicks([false, false, false]);
    setShelf('');
    setFindError(null);
  };

  const find = async (value = code, m = mode) => {
    const v = value.trim();
    if (!v) return;
    reset();
    setDone(null);
    setFinding(true);
    try {
      const res = await hubApi.counter(m, v);
      setMatch(res.data);
      setShelf(res.data.order.shelf ?? '');
      if (res.data.people.length === 1) setPerson(res.data.people[0].key);
    } catch (e) {
      const caseId = e instanceof ApiError && typeof e.code === 'string' && e.code.startsWith('CASE:') ? e.code.slice(5) : undefined;
      setFindError({ text: e instanceof Error ? e.message : 'That didn’t work. Try again.', caseId });
    } finally {
      setFinding(false);
    }
  };

  // Opened from Hub stock ("Mark collected"): look the code up straight away.
  useEffect(() => {
    const c = params.get('code');
    if (c) void find(c, mode);
  }, []);

  const switchMode = (m: CounterMode) => {
    const next = new URLSearchParams(params);
    if (m === 'collection') next.set('mode', 'collection');
    else next.delete('mode');
    next.delete('code');
    setParams(next, { replace: true });
    reset();
    setDone(null);
    if (code.trim()) void find(code, m);
  };

  const chosen = match?.people.find(p => p.key === person) ?? null;
  const allTicked = ticks.every(Boolean);
  const canSave = !!match?.action && !!chosen && allTicked && !saving;
  const why = !match
    ? 'Find the order first.'
    : !match.action
      ? match.blocked
      : !chosen
        ? 'Pick who’s at the counter.'
        : !allTicked
          ? 'Tick all three checks.'
          : null;

  const save = async () => {
    if (!match || !chosen) return;
    setSaving(true);
    try {
      const res = await hubApi.recordHandover({
        order_id: match.order.id,
        mode,
        person: chosen.key,
        id_checked: true,
        ...(mode === 'dropoff' && shelf.trim() ? { shelf: shelf.trim() } : {}),
      });
      const line =
        mode === 'dropoff'
          ? `${match.order.order_number} checked in from ${chosen.name}.`
          : `${match.order.order_number} handed to ${chosen.name}.`;
      toast.success(res.message && res.message !== 'Recorded.' ? res.message : line);
      setDone(line);
      setCode('');
      reset();
      refreshQueues();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'That didn’t work. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const secondTick = (p: CounterPerson | null) =>
    !p
      ? 'Their code or app matches'
      : p.role === 'staff' && p.code
        ? `Their staff code matches ${p.code}`
        : p.role === 'rider'
          ? 'They’re the rider on this job'
          : `${match?.order.order_number ?? 'The order'} shows in their app`;

  return (
    <div className="pb-16">
      <Seo title="Check in / out" path="/backoffice" noindex />
      <HubNav />

      <div className="mb-5 flex flex-wrap gap-2" role="radiogroup" aria-label="At the counter">
        {MODES.map(m => (
          <button
            key={m.key}
            type="button"
            role="radio"
            aria-checked={mode === m.key}
            onClick={() => mode !== m.key && switchMode(m.key)}
            className={cn(
              'h-10 rounded-[12px] px-4 text-[14px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
              mode === m.key ? 'bg-ink text-white' : 'bg-white text-ink ring-1 ring-line hover:bg-fill'
            )}
          >
            {m.label}
          </button>
        ))}
      </div>

      {done ? (
        <div className="mb-5">
          <Note tone="ok" title="Done">
            {done}
          </Note>
        </div>
      ) : null}

      {lateChecks ? (
        <div className="mb-5">
          <Note
            tone="danger"
            title={`${lateChecks} ${lateChecks === 1 ? 'item has' : 'items have'} waited ${hubHours ? `more than ${hubHours} hours` : 'past the target'} for the 7-point check`}
          >
            <Link to="/backoffice/queue" className="font-medium text-blue-press underline-offset-2 hover:underline">
              See the inspection queue
            </Link>
          </Note>
        </div>
      ) : null}

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="flex flex-col gap-5">
          <Card
            icon={<Icon3d name="box" size={26} />}
            tint="bg-[#FFF6EE]"
            title="1. Scan the code"
            description={
              mode === 'dropoff'
                ? 'The order number (GB-…) from the seller’s or staff member’s phone.'
                : 'The order number (GB-…) for a buyer, or the collection code (CL-…) for a seller.'
            }
          >
            <form
              className="flex flex-col gap-3 px-6 py-5"
              onSubmit={e => {
                e.preventDefault();
                void find();
              }}
            >
              <Label htmlFor={codeId} className="text-[14px] font-normal text-slate">
                Order or collection code
              </Label>
              <div className="flex gap-2">
                <Input
                  id={codeId}
                  value={code}
                  onChange={e => setCode(e.target.value)}
                  placeholder={mode === 'dropoff' ? EXAMPLE.order : EXAMPLE.collect}
                  aria-describedby={codeHelpId}
                  autoComplete="off"
                  className="h-12 rounded-[12px] border-line bg-white text-[18px] tracking-[0.02em]"
                />
                <Button type="submit" className={cn(primary, 'h-12 px-5')} disabled={finding || !code.trim()}>
                  {finding ? 'Finding…' : 'Find'}
                </Button>
              </div>
              <p id={codeHelpId} className="text-[13px] text-slate">
                {mode === 'dropoff'
                  ? `Order numbers look like ${EXAMPLE.order}. The part after GB- is enough.`
                  : `Buyers show the order number (${EXAMPLE.order}). Sellers collecting a failed item show ${EXAMPLE.collect}.`}{' '}
                A buyer’s return code (RT-…) is recorded on its case.
              </p>

              {findError ? (
                <Note tone="danger" title={findError.text}>
                  {findError.caseId ? (
                    <Link to={`/disputes/${findError.caseId}`} className="font-medium text-blue-press underline-offset-2 hover:underline">
                      Open the case
                    </Link>
                  ) : null}
                </Note>
              ) : null}

              {match ? (
                <div className="flex items-center gap-3 rounded-[16px] bg-fill p-3">
                  <ItemThumb src={match.order.image} alt="" />
                  <div className="min-w-0 flex-1">
                    <Link
                      to={`/backoffice/orders/${match.order.id}`}
                      className="block truncate text-[15px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                    >
                      {match.order.title}
                    </Link>
                    <div className="text-[13px] text-slate">
                      {[match.order.order_number, match.order.store, match.order.sold_at ? `sold ${dayOnly(match.order.sold_at)}` : null]
                        .filter(Boolean)
                        .join(' · ')}
                      {match.order.shelf ? ` · shelf ${match.order.shelf}` : ''}
                    </div>
                  </div>
                  {match.chip ? <ToneChip tone="info">{match.chip}</ToneChip> : null}
                </div>
              ) : null}
              {match?.blocked ? <Note tone="warn" title={match.blocked} /> : null}
            </form>
          </Card>

          <Card
            icon={<Users className="size-5 text-[#7C68E8]" aria-hidden />}
            tint="bg-[#F5F2FF]"
            title="2. Who’s at the counter?"
            description={match?.action === 'buyer_collect' ? 'The buyer on the order.' : 'From the store’s staff list.'}
          >
            <div className="flex flex-col gap-3 px-6 py-5">
              {!match?.action ? (
                <p className="text-[14px] text-slate">Find the order to see who can hand it over or take it.</p>
              ) : (
                <>
                  {match.who_note ? <p className="text-[14px] text-slate">{match.who_note}</p> : null}
                  <div role="radiogroup" aria-label="Who’s at the counter" className="flex flex-col gap-2">
                    {match.people.map(p => {
                      const on = p.key === person;
                      const tint = TINTS[CHIP_TINT[p.role] === 'violet' ? 'violet' : CHIP_TINT[p.role] === 'ok' ? 'green' : 'blue'];
                      return (
                        <button
                          key={p.key}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          onClick={() => {
                            setPerson(p.key);
                            setTicks([false, false, false]);
                          }}
                          className={cn(
                            'flex min-h-14 items-center gap-3 rounded-[16px] border px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
                            on ? 'border-blue-brand bg-blue-tint' : 'border-line bg-white hover:bg-fill'
                          )}
                        >
                          <span
                            aria-hidden
                            className="grid size-10 shrink-0 place-items-center rounded-[12px] text-[13px] font-medium"
                            style={{ backgroundColor: tint.bg, color: tint.fg }}
                          >
                            {initialsOf(p.name)}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[15px] font-medium text-ink">{p.name}</span>
                            <span className="block truncate text-[13px] text-slate">{p.sub}</span>
                          </span>
                          <ToneChip tone={CHIP_TINT[p.role]}>{p.chip}</ToneChip>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[13px] text-slate">
                    {match.action === 'buyer_collect'
                      ? 'Not the buyer? Don’t hand it over. Only the buyer can collect.'
                      : 'Not on the list? Don’t go ahead. Ask them to have the owner add them in the seller app (Store › Staff).'}
                  </p>
                </>
              )}
            </div>
          </Card>
        </div>

        <Card
          icon={<ShieldCheck className="size-5 text-[#2E9E5E]" aria-hidden />}
          tint="bg-[#EEF9F2]"
          title="3. Check their ID"
          description="Don’t hand over or accept anything until all three are ticked."
        >
          <div className="flex flex-col gap-3 px-6 py-5">
            {[
              chosen ? `Name on the ID matches ${chosen.name}` : 'Name on the ID matches the person',
              secondTick(chosen),
              'Photo on the ID is the person in front of you',
            ].map((text, i) => (
              <label
                key={i}
                className={cn(
                  'flex min-h-11 cursor-pointer items-center gap-3 text-[15px] text-ink',
                  !chosen && 'cursor-not-allowed text-faint'
                )}
              >
                <Checkbox
                  checked={ticks[i]}
                  disabled={!chosen}
                  onCheckedChange={v => setTicks(t => t.map((x, j) => (j === i ? v === true : x)))}
                  className="size-5 rounded-[6px] border-line data-checked:border-blue-brand data-checked:bg-blue-brand"
                />
                <span>{text}</span>
              </label>
            ))}

            {mode === 'dropoff' && match?.action === 'check_in' ? (
              <div className="mt-1 flex flex-col gap-2">
                <Label htmlFor={shelfId} className="text-[14px] font-normal text-slate">
                  Shelf (optional)
                </Label>
                <Input
                  id={shelfId}
                  value={shelf}
                  onChange={e => setShelf(e.target.value.toUpperCase().slice(0, 12))}
                  placeholder="A-03"
                  autoComplete="off"
                  className="h-11 w-40 rounded-[12px] border-line bg-white"
                />
              </div>
            ) : null}

            <Button className={cn(primary, 'mt-2 h-12 w-full')} disabled={!canSave} onClick={save}>
              {saving
                ? 'Saving…'
                : mode === 'dropoff'
                  ? 'Accept item · record drop-off'
                  : 'Hand over · record collection'}
            </Button>
            {why ? <p className="text-[13px] text-slate">{why}</p> : null}
            {match?.order && mode === 'dropoff' && match.action ? (
              <p className="text-[13px] text-slate">
                Then run the 7-point check on{' '}
                <Link to={`/backoffice/orders/${match.order.id}`} className="font-medium text-blue-press hover:underline">
                  the order page
                </Link>
                .
              </p>
            ) : null}
          </div>
        </Card>
      </div>
    </div>
  );
}
