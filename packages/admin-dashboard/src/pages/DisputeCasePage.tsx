import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Clock, Flag, Image as ImageIcon, Mail, Play, Scale, ShoppingBag, Wallet } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi } from '@/api';
import { Note, Row, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Seo } from '@/components/Seo';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { refreshQueues } from '@/hooks/useQueues';
import { useAccess } from '@/lib/access';
import { ago, dueLabel, money } from '@/lib/format';
import { caseApi, type CaseDesk, type MessageTo } from '@/lib/caseApi';
import { mediaUrl, thumbUrl } from '@/lib/media';
import { cn } from '@/lib/utils';
import { Card, ToneChip, dayOnly, errText, shortWhen, useLoad } from '@/pages/hub/shared';
import { DetailSkeleton, LinkButton, primary } from '@/pages/people/shared';

/**
 * /disputes/:id — one case (design: Disputes › D-115): the people, the evidence, the thread, the
 * timeline, and the decision with the money it moves. Decisions map onto what the backend does:
 * refund in full (the item comes back to the hub first) or release to the seller; asking for more
 * information is a message to both sides. Part refunds aren't possible yet.
 */

/** Cloudinary converts on delivery: ask for MP4 so .mov uploads from iPhones play in Chrome too. */
const playableUrl = (url: string) =>
  /res\.cloudinary\.com\/.+\/video\/upload\//.test(url) ? url.replace(/\.mov(\?|$)/i, '.mp4$1') : url;

type Decision = 'refund' | 'part' | 'release' | 'info';

export function DisputeCasePage() {
  const { id = '' } = useParams();
  const desk = useLoad(() => caseApi.desk(id), id);
  const c = desk.data;
  usePageCrumb(c?.case_number ?? null);

  if (desk.error && !c) return <PageLoadError area="ORD" title="We couldn’t load this case" error={desk.error} onRetry={desk.reload} />;
  if (!c) return <DetailSkeleton />;
  return <CaseView c={c} reload={desk.reload} />;
}

function CaseView({ c, reload }: { c: CaseDesk; reload: () => void }) {
  const { can } = useAccess();
  const d = c.desk;
  const [busy, setBusy] = useState<string | null>(null);
  const now = Date.now();
  const due = d.due_at ? dueLabel(d.due_at, now) : null;
  const title = c.order.gadget?.title ?? d.order.title;

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast.success(ok);
      reload();
      refreshQueues();
      return true;
    } catch (e) {
      toast.error(errText(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-5 pb-16">
      <Seo title={`Case ${c.case_number}`} path={`/disputes/${c.id}`} noindex />

      <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90 px-6 py-6">
        <div className="flex flex-wrap items-center gap-2">
          <ToneChip tone={c.in_review && d.tab === 'open' ? 'warn' : d.chip.tone}>
            {c.in_review && d.tab === 'open' ? 'Waiting for decision' : d.chip.label}
          </ToneChip>
          {d.held != null ? <ToneChip tone="neutral">{money(d.held)} held</ToneChip> : null}
          {due ? <ToneChip tone={due.tone === 'red' ? 'danger' : due.tone === 'amber' ? 'warn' : 'neutral'}>{due.text}</ToneChip> : null}
        </div>
        <div className="mt-5 flex min-w-0 items-center gap-4">
          <span className="grid size-14 shrink-0 place-items-center rounded-[16px] bg-[#FDF0F2]">
            <Flag className="size-6 text-[#D9536A]" aria-hidden />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-[30px] font-medium leading-tight tracking-[-0.02em] text-ink">
              {c.case_number} · {d.reason}
            </h1>
            <p className="mt-1 truncate text-[16px] text-slate">
              {title} · {d.buyer?.name ?? 'Buyer'} vs {d.seller?.name ?? 'Seller'} · opened {dayOnly(d.opened_at)}
            </p>
          </div>
        </div>
        <dl className="mt-6 grid grid-cols-2 gap-5 border-t border-line pt-5 sm:grid-cols-3 lg:grid-cols-5">
          <HeaderFact k="Buyer">{d.buyer?.name ?? '—'}</HeaderFact>
          <HeaderFact k="Seller">{d.seller ? `${d.seller.code} · ${d.seller.name}` : '—'}</HeaderFact>
          <HeaderFact k="Owner">
            {d.owner ? (
              d.owner.name
            ) : c.in_review && can('disputes', 'manage') ? (
              <Button
                variant="outline"
                className={cn(secondary, 'h-9 px-3')}
                disabled={busy === 'take'}
                onClick={() => run('take', () => caseApi.take(c.id), 'This case is yours now')}
              >
                Take this case
              </Button>
            ) : (
              'No one yet'
            )}
          </HeaderFact>
          <HeaderFact k="Opened">{ago(d.opened_at, now)}</HeaderFact>
          <HeaderFact k="Decision due">
            {due ? <ToneChip tone={due.tone === 'red' ? 'danger' : due.tone === 'amber' ? 'warn' : 'neutral'}>{due.text}</ToneChip> : 'Decided'}
          </HeaderFact>
        </dl>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[3fr_2fr]">
        <div className="flex flex-col gap-5">
          <EvidenceCard c={c} onSaved={reload} />
          {c.seller ? <SellerSideCard c={c} /> : null}
          <MessagesCard c={c} onSent={reload} />
          <TimelineCard c={c} />
        </div>
        <div className="flex flex-col gap-5">
          {c.in_review ? <DecisionCard c={c} onDone={reload} /> : <OutcomeCard c={c} />}
          {c.in_review ? <NextStepCard c={c} onSaved={reload} /> : null}
          {c.outcome === 'refund' ? <ReturnCard c={c} busy={busy} run={run} /> : null}
          <MoneyCard c={c} />
          <OrderCard c={c} />
        </div>
      </div>
    </div>
  );
}

function HeaderFact({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="min-w-0 lg:border-l lg:border-line lg:pl-5 lg:first:border-l-0 lg:first:pl-0">
      <dt className="text-[14px] text-slate">{k}</dt>
      <dd className="mt-2 flex min-h-[30px] items-center truncate text-[17px] font-medium text-ink">{children}</dd>
    </div>
  );
}

/* ---------------- Evidence ---------------- */

export type EvidenceTile = { url: string; label: string; video?: boolean };

/** The buyer's photos and video, the hub's photos, the seller's photos and the first listing photo. */
export const evidenceTiles = (c: CaseDesk): EvidenceTile[] => [
  ...c.photos.map(url => ({ url, label: 'Buyer photo' })),
  ...c.videos.map(url => ({ url, label: 'Buyer video', video: true })),
  ...(c.desk.hub_check?.photos ?? []).map(url => ({ url, label: 'Hub photo' })),
  ...(c.seller?.files ?? []).filter(f => f.kind !== 'pdf').map(f => ({ url: f.url, label: 'Seller’s file', video: f.kind === 'video' })),
  ...c.desk.listing.images.slice(0, 1).map(url => ({ url, label: 'Listing photo' })),
];

export function EvidenceTiles({ tiles, size = 'lg' }: { tiles: EvidenceTile[]; size?: 'sm' | 'lg' }) {
  if (!tiles.length) return <p className="text-[14px] text-slate">No photos or video yet.</p>;
  return (
    <div className={cn('grid gap-3', size === 'lg' ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-4')}>
      {tiles.map((t, i) => (
        <a
          key={`${t.url}-${i}`}
          href={mediaUrl(t.video ? playableUrl(t.url) : t.url)}
          target="_blank"
          rel="noreferrer"
          className="group relative block aspect-square overflow-hidden rounded-[16px] bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
          aria-label={`${t.label} (opens in a new tab)`}
        >
          {t.video ? (
            <span className="grid size-full place-items-center bg-ink/90">
              <Play className="size-7 text-white" aria-hidden />
            </span>
          ) : (
            <img src={thumbUrl(t.url, 200)} alt="" loading="lazy" className="size-full object-cover" />
          )}
          <span className="absolute bottom-2 left-2 rounded-[8px] bg-white px-2 py-0.5 text-[12px] font-medium text-ink">{t.label}</span>
        </a>
      ))}
    </div>
  );
}

const sameRows = (a: { label: string; value: string }[], b: { label: string; value: string }[]) =>
  a.length === b.length && a.every((r, i) => r.label === b[i].label && r.value === b[i].value);

function EvidenceCard({ c, onSaved }: { c: CaseDesk; onSaved: () => void }) {
  const d = c.desk;
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState(c.hub_findings);
  const [saving, setSaving] = useState(false);
  useEffect(() => setRows(c.hub_findings), [c.hub_findings]);
  const clean = rows.map(r => ({ label: r.label.trim(), value: r.value.trim() })).filter(r => r.label || r.value);
  const valid = clean.every(r => r.label && r.value);
  const changed = !sameRows(clean, c.hub_findings);

  const listingSaid = [d.listing.condition, d.listing.battery_health != null ? `Battery ${d.listing.battery_health}%` : null]
    .filter(Boolean)
    .join(' · ');
  const hubCheck = d.hub_check
    ? `${d.hub_check.passed === d.hub_check.total ? 'Passed' : 'Didn’t pass'} · ${d.hub_check.passed} of ${d.hub_check.total} on intake`
    : 'Not checked at the hub';
  const rating = d.seller
    ? `${d.seller.rating != null ? `${d.seller.rating} from ${d.seller.ratings} ${d.seller.ratings === 1 ? 'rating' : 'ratings'}` : 'No ratings yet'} · ${d.seller.past_cases} past ${d.seller.past_cases === 1 ? 'case' : 'cases'}`
    : '—';

  return (
    <Card
      icon={<ImageIcon className="size-5 text-[#7C68E8]" aria-hidden />}
      tint="bg-[#F5F2FF]"
      title="Evidence"
      description="From the buyer, the hub and the seller’s listing."
    >
      <div className="px-6 py-5">
        <EvidenceTiles tiles={evidenceTiles(c)} />
      </div>
      <dl className="border-t border-line px-6 py-1">
        <Row k="Listing said">{listingSaid || '—'}</Row>
        <Row k="Buyer says">
          {c.problem.label}
          <span className="block text-slate">“{c.problem.description}”</span>
        </Row>
        <Row k="Hub check">{hubCheck}</Row>
        {c.hub_findings.map((r, i) => (
          <Row key={i} k={r.label}>
            {r.value}
          </Row>
        ))}
        <Row k="Seller record">{rating}</Row>
      </dl>
      <div className="border-t border-line px-6 py-4">
        {!editing ? (
          <Button variant="outline" className={cn(secondary, 'px-3.5')} onClick={() => setEditing(true)}>
            {c.hub_findings.length ? 'Edit what the hub found' : 'Add what the hub found'}
          </Button>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-[13px] text-slate">Short rows the buyer and seller both see, like “Battery health at hub” · “71%”.</p>
            {rows.map((r, i) => (
              <div key={i} className="flex gap-2">
                <Input
                  value={r.label}
                  aria-label={`Row ${i + 1} label`}
                  placeholder="Battery health at hub"
                  onChange={e => setRows(x => x.map((y, j) => (j === i ? { ...y, label: e.target.value.slice(0, 40) } : y)))}
                  className="h-10 min-w-0 flex-1 rounded-[12px] border-line bg-white"
                />
                <Input
                  value={r.value}
                  aria-label={`Row ${i + 1} value`}
                  placeholder="71%"
                  onChange={e => setRows(x => x.map((y, j) => (j === i ? { ...y, value: e.target.value.slice(0, 60) } : y)))}
                  className="h-10 w-32 min-w-0 rounded-[12px] border-line bg-white"
                />
                <Button variant="ghost" className="h-10 shrink-0 px-2 text-[14px]" onClick={() => setRows(x => x.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              </div>
            ))}
            {!valid ? <p className="text-[13px] text-[#D9536A]">Each row needs a label and a value.</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" className="h-10 px-3 text-[14px]" disabled={rows.length >= 8} onClick={() => setRows(x => [...x, { label: '', value: '' }])}>
                Add a row
              </Button>
              <Button
                className={primary}
                disabled={saving || !valid || !changed}
                onClick={async () => {
                  setSaving(true);
                  try {
                    await adminApi.disputeHubFindings(c.id, clean);
                    toast.success('Hub findings saved');
                    setEditing(false);
                    onSaved();
                  } catch (e) {
                    toast.error(errText(e));
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                Save rows
              </Button>
              <Button
                variant="ghost"
                className="h-10 px-3 text-[14px]"
                onClick={() => {
                  setRows(c.hub_findings);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

function SellerSideCard({ c }: { c: CaseDesk }) {
  const s = c.seller!;
  const pdfs = s.files.filter(f => f.kind === 'pdf');
  return (
    <Card icon={<ShoppingBag className="size-5 text-[#7C68E8]" aria-hidden />} tint="bg-[#F5F2FF]" title="Seller’s side">
      <div className="flex flex-col gap-2 px-6 py-5 text-[14px]">
        {s.accepted_at ? (
          <p className="text-ink">Accepted the return and refund · {shortWhen(s.accepted_at)}</p>
        ) : s.replied_at ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <ToneChip tone={s.position === 'matched' ? 'info' : 'warn'}>{s.position_label ?? 'Replied'}</ToneChip>
              <span className="text-[13px] text-slate">Replied {shortWhen(s.replied_at)}</span>
            </div>
            {s.reply ? <p className="text-ink">“{s.reply}”</p> : null}
          </>
        ) : (
          <p className="text-slate">No reply yet.{c.in_review ? ` Their 48 hours end ${shortWhen(s.respond_by)}.` : ''}</p>
        )}
        {s.second_review_requested_at ? (
          <Note tone="info" title={`Asked for a second review · ${shortWhen(s.second_review_requested_at)}`} />
        ) : null}
        {pdfs.map(f => (
          <a key={f.url} href={mediaUrl(f.url)} target="_blank" rel="noreferrer" className="self-start font-medium text-blue-press hover:underline">
            {f.name} (PDF)
          </a>
        ))}
      </div>
    </Card>
  );
}

/* ---------------- Messages ---------------- */

const TO_LABEL: Record<MessageTo, string> = { seller: 'To seller', buyer: 'To buyer', both: 'To both' };

function MessagesCard({ c, onSent }: { c: CaseDesk; onSent: () => void }) {
  const [to, setTo] = useState<MessageTo>('seller');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const inputId = useId();
  const authorLine = (m: CaseDesk['messages'][number]) => {
    if (m.role === 'buyer') return `${c.desk.buyer?.name ?? 'Buyer'} (buyer)`;
    if (m.role === 'seller') return `${c.desk.seller?.name ?? 'Seller'} (seller)`;
    const who = m.team_member ? `Our team · ${m.team_member}` : 'Our team';
    return `${who} → ${m.audience === 'buyer' ? 'buyer only' : m.audience === 'seller' ? 'seller only' : 'both'}`;
  };
  return (
    <Card
      icon={<Mail className="size-5 text-[#3E6AF0]" aria-hidden />}
      tint="bg-blue-tint"
      title="Messages"
      description="Your messages go to the buyer, the seller, or both. Only who you send to sees it."
    >
      <ul className="flex flex-col gap-4 px-6 py-5">
        {c.messages.map(m => (
          <li key={m.id} className="flex flex-col items-start gap-1">
            <span className="text-[13px] text-slate">
              {authorLine(m)} · {shortWhen(m.at)}
            </span>
            <span
              className={cn(
                'max-w-[92%] whitespace-pre-line rounded-[14px] px-3.5 py-2 text-[14px]',
                m.role === 'team' ? 'bg-[#FFF6EE] text-[#8A4A12]' : m.role === 'seller' ? 'bg-blue-tint text-ink' : 'bg-fill text-ink'
              )}
            >
              {m.body}
            </span>
          </li>
        ))}
        {!c.messages.length ? <li className="text-[14px] text-slate">No messages yet.</li> : null}
      </ul>
      {c.in_review ? (
        <form
          className="flex flex-col gap-2 border-t border-line px-6 py-4"
          onSubmit={async e => {
            e.preventDefault();
            if (!body.trim()) return;
            setSending(true);
            try {
              await caseApi.message(c.id, body.trim(), to);
              toast.success(`Sent ${to === 'both' ? 'to both' : `to the ${to}`}`);
              setBody('');
              onSent();
            } catch (err) {
              toast.error(errText(err));
            } finally {
              setSending(false);
            }
          }}
        >
          <Label htmlFor={inputId}>Message</Label>
          <div className="flex flex-wrap gap-2">
            <Select value={to} onValueChange={v => setTo(v as MessageTo)}>
              <SelectTrigger aria-label="Send to" className="h-10 w-[130px] rounded-[12px] border-line">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" className="z-[100] bg-white">
                {(Object.keys(TO_LABEL) as MessageTo[]).map(k => (
                  <SelectItem key={k} value={k}>
                    {TO_LABEL[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              id={inputId}
              value={body}
              maxLength={2000}
              onChange={e => setBody(e.target.value)}
              placeholder="Write a message"
              className="h-10 min-w-0 flex-1 rounded-[12px] border-line bg-white"
            />
            <Button type="submit" variant="outline" className={cn(secondary, 'px-4')} disabled={sending || !body.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </form>
      ) : null}
    </Card>
  );
}

function TimelineCard({ c }: { c: CaseDesk }) {
  return (
    <Card icon={<Clock className="size-5 text-slate" aria-hidden />} title="Timeline" description="Every step so far.">
      <ol className="px-6 py-5">
        {c.desk.timeline.map((s, i, all) => (
          <li key={`${s.key}-${i}`} className="relative flex gap-3 pb-5 last:pb-0">
            {i < all.length - 1 ? <span aria-hidden className="absolute left-[5px] top-4 h-full w-0.5 bg-[#2E9E5E]/40" /> : null}
            <span
              aria-hidden
              className={cn(
                'relative mt-1 size-3 shrink-0 rounded-full',
                s.state === 'done' ? 'bg-[#2E9E5E]' : s.state === 'current' ? 'border-2 border-blue-brand bg-white' : 'border-2 border-line bg-white'
              )}
            />
            <div className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3">
              <div className="min-w-0">
                <div className={cn('text-[14px] font-medium', s.state === 'current' ? 'text-blue-press' : 'text-ink')}>{s.label}</div>
                {s.sub ? <div className="text-[13px] text-slate">{s.sub}</div> : null}
              </div>
              {s.at ? <span className="text-[13px] text-slate">{shortWhen(s.at)}</span> : null}
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

/* ---------------- Decision ---------------- */

function DecisionCard({ c, onDone }: { c: CaseDesk; onDone: () => void }) {
  const { can } = useAccess();
  const [choice, setChoice] = useState<Decision | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const textId = useId();
  const sellerAskedAgain = !!c.seller?.second_review_requested_at && c.outcome === 'refund';
  const canManage = can('disputes', 'manage');

  const options: { key: Decision; title: string; sub: string; disabled?: string }[] = [
    { key: 'refund', title: 'Refund the buyer in full', sub: `${money(c.order.total_amount)} back · the item returns to the seller` },
    { key: 'part', title: 'Part refund', sub: 'Buyer keeps it · seller gets the rest', disabled: 'Needs a decision' },
    { key: 'release', title: 'Release to the seller', sub: 'The buyer’s claim isn’t supported' },
    { key: 'info', title: 'Ask for more information', sub: 'A message to both sides; the case stays open' },
  ];

  const submit = async () => {
    if (!choice) return;
    setBusy(true);
    try {
      if (choice === 'info') {
        await caseApi.message(c.id, text.trim(), 'both');
        toast.success('Asked both sides');
      } else {
        await adminApi.decideDispute(c.id, choice === 'refund' ? 'refund' : 'not_upheld', text.trim());
        toast.success(choice === 'refund' ? 'Refund decided. The buyer sends the item back first.' : 'Released to the seller');
      }
      setText('');
      setChoice(null);
      onDone();
      refreshQueues();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = choice && choice !== 'part' && (choice === 'info' ? text.trim().length >= 2 : text.trim().length >= 10);
  return (
    <Card icon={<Scale className="size-5 text-[#DB7A2E]" aria-hidden />} tint="bg-[#FFF6EE]" title="Decision" description="Money stays in escrow until you decide.">
      <div className="flex flex-col gap-2 px-6 py-5">
        {sellerAskedAgain ? (
          <Note tone="info" title="The seller asked for a second review">
            Decide it again before the buyer is refunded.
          </Note>
        ) : null}
        <div role="radiogroup" aria-label="Decision" className="flex flex-col gap-2">
          {options.map(o => {
            const on = choice === o.key;
            return (
              <button
                key={o.key}
                type="button"
                role="radio"
                aria-checked={on}
                aria-disabled={!!o.disabled || !canManage}
                disabled={!!o.disabled || !canManage}
                onClick={() => setChoice(o.key)}
                className={cn(
                  'flex items-start justify-between gap-3 rounded-[14px] border px-3.5 py-2.5 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
                  on ? 'border-blue-brand bg-blue-tint' : 'border-line bg-white hover:bg-fill',
                  (o.disabled || !canManage) && 'cursor-not-allowed hover:bg-white'
                )}
              >
                <span className="min-w-0">
                  <span className={cn('block text-[14px] font-medium', o.disabled ? 'text-faint' : 'text-ink')}>{o.title}</span>
                  <span className={cn('block text-[13px]', o.disabled ? 'text-faint' : 'text-slate')}>{o.sub}</span>
                </span>
                {o.disabled ? <ToneChip tone="neutral">{o.disabled}</ToneChip> : null}
              </button>
            );
          })}
        </div>
        {choice && choice !== 'part' ? (
          <div className="mt-2 flex flex-col gap-2">
            <Label htmlFor={textId}>
              {choice === 'info' ? 'What you need from them (both see it)' : 'What our team found (the buyer and seller see this)'}
            </Label>
            <Textarea id={textId} value={text} onChange={e => setText(e.target.value)} className="min-h-[88px] rounded-[12px]" />
          </div>
        ) : null}
        <Button className={cn(primary, 'mt-2 w-full')} disabled={busy || !ready || !canManage} onClick={submit}>
          {busy ? 'Saving…' : choice === 'info' ? 'Send to both' : 'Make decision'}
        </Button>
        <p className="text-[13px] text-slate">
          {!canManage
            ? 'Your role can see this case but not decide it.'
            : choice === 'refund'
              ? 'The seller’s money stays held until the item is back at the hub; then the buyer is refunded in full.'
              : choice === 'release'
                ? 'The buyer keeps the item and the seller is paid in the next payout run.'
                : choice && choice !== 'info' && text.trim().length < 10
                  ? 'Write what you found (10 characters or more).'
                  : 'Part refunds aren’t possible yet: that needs a decision on how the money splits.'}
        </p>
      </div>
    </Card>
  );
}

function OutcomeCard({ c }: { c: CaseDesk }) {
  return (
    <Card icon={<Scale className="size-5 text-[#DB7A2E]" aria-hidden />} tint="bg-[#FFF6EE]" title="Decision" description={c.decided_at ? `Decided ${shortWhen(c.decided_at)}` : undefined}>
      <div className="flex flex-col gap-2 px-6 py-5">
        <ToneChip tone={c.desk.chip.tone}>{c.desk.chip.label}</ToneChip>
        {c.findings ? <p className="text-[14px] text-ink">“{c.findings}”</p> : null}
      </div>
    </Card>
  );
}

function NextStepCard({ c, onSaved }: { c: CaseDesk; onSaved: () => void }) {
  const [text, setText] = useState(c.next_step ?? '');
  const [saving, setSaving] = useState(false);
  const id = useId();
  useEffect(() => setText(c.next_step ?? ''), [c.next_step]);
  return (
    <Card icon={<Clock className="size-5 text-[#3E6AF0]" aria-hidden />} tint="bg-blue-tint" title="Next step the buyer sees" description="One short line under Team review in the app.">
      <form
        className="flex gap-2 px-6 py-5"
        onSubmit={async e => {
          e.preventDefault();
          setSaving(true);
          try {
            await adminApi.disputeNextStep(c.id, text);
            toast.success('Next step updated');
            onSaved();
          } catch (err) {
            toast.error(errText(err));
          } finally {
            setSaving(false);
          }
        }}
      >
        <label htmlFor={id} className="sr-only">
          Next step the buyer sees
        </label>
        <Input
          id={id}
          value={text}
          onChange={e => setText(e.target.value.slice(0, 120))}
          placeholder="Hub re-test tomorrow"
          className="h-10 min-w-0 flex-1 rounded-[12px] border-line bg-white"
        />
        <Button type="submit" variant="outline" className={cn(secondary, 'px-4')} disabled={saving || text.trim() === (c.next_step ?? '')}>
          Save
        </Button>
      </form>
    </Card>
  );
}

function ReturnCard({
  c,
  busy,
  run,
}: {
  c: CaseDesk;
  busy: string | null;
  run: (key: string, fn: () => Promise<unknown>, ok: string) => Promise<boolean>;
}) {
  const r = c.return;
  const back = c.seller?.item_return ?? null;
  const sellerReview = !!c.seller?.second_review_requested_at && c.in_review;
  return (
    <Card icon={<ShoppingBag className="size-5 text-[#7C68E8]" aria-hidden />} tint="bg-[#F5F2FF]" title="Return and refund">
      <div className="flex flex-col gap-3 px-6 py-5 text-[14px]">
        {r ? (
          <>
            <p className="text-ink">
              Code <span className="font-medium tabular-nums">{r.code}</span> · {r.method === 'pickup' ? 'Rider pickup' : 'Drop-off at the hub'} · due {dayOnly(r.due_at)}
            </p>
            <p className="text-slate">
              {r.status === 'refunded'
                ? `Refunded ${shortWhen(r.refunded_at)} to ${r.refund_destination === 'card' ? 'their card' : 'their wallet'}.`
                : r.status === 'received'
                  ? 'At the hub. The refund is on its way.'
                  : 'Waiting for the item to reach the hub.'}
            </p>
            {r.status !== 'refunded' && sellerReview ? (
              <Note tone="warn" title="The seller asked for a second review">
                Decide it again before refunding the buyer.
              </Note>
            ) : r.status !== 'refunded' ? (
              <Button
                variant="outline"
                className={cn(redOutline, 'self-start px-4')}
                disabled={busy === 'received'}
                onClick={() => run('received', () => adminApi.disputeReturnReceived(c.id), 'Refund started')}
              >
                Mark received and refund {money(c.order.total_amount)}
              </Button>
            ) : null}
          </>
        ) : (
          <p className="text-slate">The buyer hasn’t started the return yet.</p>
        )}
        {back ? (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <p className="font-medium text-ink">Back to the seller</p>
            <p className="text-slate">
              {back.method === 'deliver'
                ? `Rider to their shop · ${money(back.delivery_fee)} off their next payout${back.charge ? ` (${back.charge.status})` : ''}`
                : back.method === 'collect'
                  ? `They collect it from the hub with ${back.code} · free for ${back.free_days} days`
                  : 'The seller hasn’t chosen how to get it back yet.'}
            </p>
            {back.returned_at ? (
              <p className="text-slate">Handed back {shortWhen(back.returned_at)}.</p>
            ) : r && ['received', 'refunded'].includes(r.status) ? (
              <p className="text-slate">
                {back.method === 'deliver' ? (
                  <>
                    Give it a rider in{' '}
                    <Link to="/backoffice/riders" className="font-medium text-blue-press hover:underline">
                      Riders & deliveries
                    </Link>
                    .
                  </>
                ) : (
                  <>
                    Hand it over at the{' '}
                    <Link to={`/backoffice?mode=collection&code=${encodeURIComponent(back.code)}`} className="font-medium text-blue-press hover:underline">
                      hub counter
                    </Link>{' '}
                    (their ID is checked there).
                  </>
                )}
              </p>
            ) : (
              <p className="text-[13px] text-slate">It can go back once it’s at the hub.</p>
            )}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function MoneyCard({ c }: { c: CaseDesk }) {
  const m = c.desk.money;
  return (
    <Card
      icon={<Wallet className="size-5 text-[#2E9E5E]" aria-hidden />}
      tint="bg-[#EEF9F2]"
      title="Money"
      description={c.desk.held != null ? 'Held in escrow for this order.' : m.payout_status === 'paid' ? 'Already paid to the seller.' : 'Not held for this order now.'}
    >
      <dl className="px-6 py-1">
        <Row k="Buyer paid">
          <span className="tabular-nums">{money(m.buyer_paid)}</span>
        </Row>
        <Row k="Seller would get">
          <span className="tabular-nums">{money(m.seller_would_get)}</span>
        </Row>
        <Row k="Our fee">
          <span className="tabular-nums">{money(m.our_fee)}</span>
        </Row>
        {m.delivery_fee ? (
          <Row k="Delivery fee">
            <span className="tabular-nums">{money(m.delivery_fee)}</span>
          </Row>
        ) : null}
        {m.method ? <Row k="Paid with">{m.method}</Row> : null}
        {m.reference ? (
          <Row k="Paystack reference">
            <span className="break-all tabular-nums">{m.reference}</span>
          </Row>
        ) : null}
      </dl>
    </Card>
  );
}

function OrderCard({ c }: { c: CaseDesk }) {
  const { can } = useAccess();
  const o = c.desk.order;
  const hub = c.desk.hub_check;
  return (
    <Card
      icon={<ShoppingBag className="size-5 text-[#3E6AF0]" aria-hidden />}
      tint="bg-blue-tint"
      title="Order"
      description={`${o.order_number} · bought ${dayOnly(o.bought_at)}`}
      right={can('inspections') ? <LinkButton to={`/backoffice/orders/${o.id}`}>Open order</LinkButton> : null}
    >
      <dl className="px-6 py-1">
        <Row k="Item">{o.title}</Row>
        <Row k="Inspection">{hub ? `${hub.passed === hub.total ? 'Passed' : 'Didn’t pass'} · ${hub.passed} of ${hub.total}` : 'Not checked'}</Row>
        <Row k={o.delivery_method === 'pickup' ? 'Collected' : 'Delivered'}>{o.delivered_at ? shortWhen(o.delivered_at) : 'Not yet'}</Row>
      </dl>
    </Card>
  );
}
