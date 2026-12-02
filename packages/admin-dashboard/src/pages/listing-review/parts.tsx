import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  CHANGE_REASONS,
  CONDITION_GRADES,
  PARTS_HISTORY_OPTIONS,
  PART_SOURCES,
  changeReasonByKey,
  photoSlotsFor,
  profileByKey,
} from '@gadget-bidding/shared';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Chip, Note, Row } from '@/components/SellerApplicationPanel';
import type { Tone } from '@/components/shared';
import { refreshQueues } from '@/hooks/useQueues';
import { friendlyTime, label, money } from '@/lib/format';
import { listingReviewApi, type CheckTone, type CompareRow, type ListingCheck, type ReviewListing } from '@/lib/listingReviewApi';
import { mediaUrl, thumbUrl } from '@/lib/media';
import { cn } from '@/lib/utils';
import { errorText } from '../people/shared';

/* ---------------- Status and check chips ---------------- */

export const CHECK_TONE: Record<CheckTone, Tone> = { ok: 'ok', look: 'warn', problem: 'danger', not_run: 'neutral' };
export const CHECK_TEXT: Record<CheckTone, string> = {
  ok: 'text-[#2E9E5E]',
  look: 'text-[#DB7A2E]',
  problem: 'text-[#D9536A]',
  not_run: 'text-slate',
};
const COMPARE_RESULT: Record<CheckTone, string> = { ok: 'Matches', look: 'Check', problem: 'Problem', not_run: 'Not run' };

/** Where a listing stands in review. Status 'rejected' is "Changes requested" unless it was turned down for good. */
export const listingStatus = (status: string | null | undefined, final: boolean): { text: string; tone: Tone } => {
  switch (status) {
    case 'pending':
      return { text: 'Waiting for review', tone: 'info' };
    case 'listed':
      return { text: 'Live', tone: 'info' };
    case 'approved':
      return { text: 'Approved · not live', tone: 'ok' };
    case 'sold':
      return { text: 'Sold', tone: 'neutral' };
    case 'rejected':
      return final ? { text: 'Rejected', tone: 'danger' } : { text: 'Changes requested', tone: 'warn' };
    default:
      return { text: label(status), tone: 'neutral' };
  }
};

export const DECISION_TEXT = { approved: 'Approved', changes_requested: 'Changes requested', rejected: 'Rejected' } as const;

/** 40 → "40 min", 190 → "3h 10m", 3000 → "2 days" */
export const minutesText = (minutes: number) => {
  const m = Math.max(0, Math.floor(minutes));
  if (m < 60) return `${Math.max(1, m)} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)} days`;
};

/** How long since `iso`: "40 min", "3h 10m", "2 days". */
export const waitText = (iso: string | null | undefined, now = Date.now()) =>
  iso ? minutesText((now - new Date(iso).getTime()) / 60_000) : '—';

export const rangeText = (r: { low: number; high: number } | null | undefined) =>
  r ? `${money(r.low)}–${money(r.high)}` : 'Not enough sales';

export const gradeText = (condition: string | null | undefined) =>
  CONDITION_GRADES.find(g => g.key === condition)?.label ?? label(condition);

const days = (hours?: number | null) => (hours ? `${Math.round(hours / 24)} day${hours === 24 ? '' : 's'}` : '—');
const specValue = (v: unknown) => (Array.isArray(v) ? v.join(', ') : v == null || v === '' ? 'Not given' : String(v));

/* ---------------- Photos ---------------- */

export type Photo = { key: string; label: string; src: string | null; optional: boolean };

/** Listing-flow photos in the profile's order (empty slots too); older listings: their images. */
export const photosOf = (item: Pick<ReviewListing, 'profile' | 'specifications' | 'images'>): Photo[] => {
  const profile = profileByKey(item.profile);
  const specs = item.specifications ?? {};
  if (!profile) return (item.images ?? []).map((src, i) => ({ key: String(i), label: `Photo ${i + 1}`, src, optional: false }));
  const damage = Array.isArray(specs.damage) && specs.damage.length > 0;
  const photos: Record<string, string> = specs.photos ?? {};
  return photoSlotsFor(profile, damage).map(s => ({
    key: s.key,
    label: s.label,
    src: photos[s.key] ?? null,
    optional: !s.required && !s.ifDamage,
  }));
};

/** Photo tiles with their slot names. Optional slots the seller skipped are left out; missing required ones show. */
export function PhotoGrid({ item, columns = 'grid-cols-2 sm:grid-cols-4' }: { item: ReviewListing; columns?: string }) {
  const photos = photosOf(item).filter(p => p.src || !p.optional);
  if (!photos.length) return <p className="text-[14px] text-slate">No photos.</p>;
  return (
    <ul className={cn('grid gap-3', columns)}>
      {photos.map(p => (
        <li key={p.key}>
          {p.src ? (
            <a
              href={mediaUrl(p.src)}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open the ${p.label} photo in a new tab`}
              className="relative block overflow-hidden rounded-[18px] border border-line bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              <img src={thumbUrl(p.src, 320)} alt={p.label} loading="lazy" className="aspect-square w-full object-cover" />
              <span className="absolute bottom-2 left-2 max-w-[calc(100%-16px)] truncate rounded-[8px] bg-white/90 px-2 py-0.5 text-[13px] text-ink">
                {p.label}
              </span>
            </a>
          ) : (
            <div className="grid aspect-square w-full place-items-center rounded-[18px] border border-dashed border-[#D9536A] bg-[#FDF0F2] px-3 text-center text-[13px] text-[#D9536A]">
              {p.label} · missing
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

/* ---------------- Checks ---------------- */

/** "Seller says vs. our checks" */
export function CompareTable({ rows }: { rows: CompareRow[] }) {
  return (
    <div className="overflow-x-auto rounded-[18px] border border-line bg-white">
      <table className="w-full min-w-[560px] border-collapse text-left">
        <thead>
          <tr className="border-b border-line">
            {['Detail', 'Seller says', 'Our check', 'Result'].map((h, i) => (
              <th
                key={h}
                scope="col"
                className={cn('px-4 py-3 text-[13px] font-medium uppercase tracking-[0.04em] text-slate', i === 3 && 'text-right')}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.key} className="border-b border-line last:border-0">
              <td className="px-4 py-3 text-[14px] text-slate">{r.label}</td>
              <td className="px-4 py-3 text-[14px] text-ink tabular-nums">{r.seller}</td>
              <td className="px-4 py-3 text-[14px] text-slate">{r.ours}</td>
              <td className="px-4 py-3 text-right">
                <Chip tone={CHECK_TONE[r.tone]}>{COMPARE_RESULT[r.tone]}</Chip>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Automatic checks: label and result. */
export function ChecksRows({ checks }: { checks: ListingCheck[] }) {
  if (!checks.length) return <p className="px-6 py-5 text-[14px] text-slate">No automatic checks apply to this listing.</p>;
  return (
    <dl>
      {checks.map(c => (
        <div key={c.key} className="flex items-center gap-3 border-b border-line px-6 py-3.5 last:border-0">
          <dt className="min-w-0 flex-1 text-[14px] text-slate">{c.label}</dt>
          <dd>
            <Chip tone={CHECK_TONE[c.tone]}>{c.result}</Chip>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/* ---------------- What the seller wrote ---------------- */

/** Everything the seller gave, as buyers will read it (and the full IMEI / serial, staff only). */
export function SellerWrote({ item }: { item: ReviewListing }) {
  const specs = item.specifications ?? {};
  const profile = profileByKey(item.profile);
  const repairs = specs.repairs ?? {};
  const changedParts = Object.entries((repairs.parts ?? {}) as Record<string, string>);
  const options = (keys: unknown, list: { key: string; label: string }[] | undefined) =>
    Array.isArray(keys) && keys.length ? keys.map(k => list?.find(o => o.key === k)?.label ?? k).join(', ') : 'None';
  const idName = item.identifier_kind === 'imei' ? 'IMEI' : 'Serial number';
  const s = item.auction_settings;
  return (
    <dl className="px-6">
      <Row k="Model">{[item.brand, item.model].filter(Boolean).join(' ') || '—'}</Row>
      {(profile?.specs ?? []).map(f => (
        <Row key={f.key} k={f.label}>
          {specValue(specs[f.key])}
        </Row>
      ))}
      {item.identifier_kind && item.identifier_kind !== 'none' ? (
        <Row k={idName}>
          <span className="font-medium tabular-nums tracking-[0.02em]">{item.device_identifier ?? 'Not given'}</span>
          <span className="block text-[13px] text-slate">
            Only our team sees the full number. Buyers see {specs.identifier_masked ?? 'nothing'}.
          </span>
        </Row>
      ) : null}
      <Row k="Condition">{gradeText(item.condition)}</Row>
      {profile?.batteryHealth ? (
        <Row k="Battery">{typeof specs.battery_health === 'number' ? `${specs.battery_health}%` : 'Not stated'}</Row>
      ) : null}
      {profile ? (
        <>
          <Row k="Not working">{options(specs.faults, profile.faults)}</Row>
          <Row k="In the box">{options(specs.included, profile.inBox)}</Row>
          <Row k="Repairs">
            {repairs.opened === 'never'
              ? 'Never opened or repaired'
              : repairs.opened === 'not_sure'
                ? 'Not sure if it was opened'
                : changedParts.length
                  ? changedParts
                      .map(
                        ([key, src]) =>
                          `${profile.parts.find(p => p.key === key)?.label ?? key} (${PART_SOURCES.find(x => x.key === src)?.label ?? src})`
                      )
                      .join(', ')
                  : 'Opened, no parts changed'}
            {repairs.parts_history ? (
              <span className="block text-[13px] text-slate">
                Parts & Service History:{' '}
                {PARTS_HISTORY_OPTIONS.find(o => o.key === repairs.parts_history)?.label ?? repairs.parts_history}
              </span>
            ) : null}
          </Row>
          {profile.locks.length ? (
            <Row k="Locks">{specs.locks_confirmed ? `Confirmed: ${profile.locks.join('; ')}` : 'Not confirmed'}</Row>
          ) : null}
        </>
      ) : null}
      <Row k="Duration">
        {days(s.duration_hours)} · {s.start_now ? 'starts when approved' : 'starts a day after approval'}
      </Row>
      <Row k="Hidden lowest price">{s.reserve_price != null ? money(s.reserve_price) : 'None'}</Row>
      {item.seller_note ? <Row k="Note for bidders">“{item.seller_note}”</Row> : null}
      <Row k="Description">
        <span className="whitespace-pre-line">{item.description}</span>
      </Row>
      <Row k="Statement">
        “This item is mine to sell, and the details are true.”
        <span className="block text-[13px] text-slate">
          {item.seller_attested_at ? 'Confirmed by the seller' : 'Not confirmed'}
        </span>
      </Row>
    </dl>
  );
}

/* ---------------- Reasons ---------------- */

/** Pick what the seller should fix. Selected reasons use the blue selected state. */
export function ReasonPicker({
  selected,
  onToggle,
  disabled,
  className,
}: {
  selected: string[];
  onToggle: (key: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div role="group" aria-label="Reasons to send back" className={cn('flex flex-wrap gap-2', className)}>
      {CHANGE_REASONS.map(r => {
        const on = selected.includes(r.key);
        return (
          <button
            key={r.key}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onToggle(r.key)}
            title={r.seller}
            className={cn(
              'inline-flex h-9 items-center rounded-[10px] border px-3 text-[14px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand disabled:text-faint',
              on ? 'border-blue-brand bg-blue-tint text-blue-press' : 'border-line bg-white text-ink hover:bg-fill'
            )}
          >
            {r.label}
          </button>
        );
      })}
    </div>
  );
}

export const reasonLabels = (keys: string[]) => keys.map(k => changeReasonByKey(k)?.label ?? k);

/* ---------------- Decisions ---------------- */

/**
 * Approve, send back with reasons, or reject for good. Each asks before it acts and refreshes the
 * rail counts after. Returns true when the decision was saved.
 */
export function useReviewDecisions(onDone: (kind: 'approved' | 'changes' | 'rejected') => void) {
  const { confirm, prompt } = useConfirmDialog();
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>, ok: string, desc: string, kind: 'approved' | 'changes' | 'rejected') => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok, { description: desc });
      refreshQueues();
      onDone(kind);
      return true;
    } catch (e) {
      toast.error('That didn’t save', { description: errorText(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const approve = async (item: Pick<ReviewListing, 'id' | 'title' | 'auction_settings'>, checklist: string[], ask = true) => {
    if (
      ask &&
      !(await confirm({
        title: `Put ${item.title} live?`,
        description: item.auction_settings.start_now
          ? `The auction starts now and runs ${days(item.auction_settings.duration_hours)}. The seller is told.`
          : 'The auction starts a day from now. The seller is told.',
        confirmLabel: 'Approve and go live',
      }))
    )
      return false;
    return run(() => listingReviewApi.approve(item.id, checklist), 'Approved', 'It’s live. The seller has been told.', 'approved');
  };

  const requestChanges = async (item: Pick<ReviewListing, 'id' | 'title'>, reasons: string[]) => {
    const picked = reasonLabels(reasons);
    const note = await prompt(picked.length ? 'Anything else? (optional)' : 'What should the seller fix?', '', {
      title: `Send ${item.title} back?`,
      description: picked.length
        ? `The seller is asked to: ${picked.join(', ').toLowerCase()}. They fix it and send it again, and it comes back to this queue.`
        : 'The seller reads your note, fixes the listing and sends it again. It comes back to this queue.',
      placeholder: 'e.g. The serial number in photo 5 is blurry.',
      confirmLabel: 'Send back to the seller',
      required: !picked.length,
    });
    if (note === null) return false;
    return run(
      () => listingReviewApi.requestChanges(item.id, reasons, note),
      'Sent back to the seller',
      'They’ll see what to fix in the app.',
      'changes'
    );
  };

  const turnDown = async (item: Pick<ReviewListing, 'id' | 'title'>) => {
    const reason = await prompt('Why? The seller reads this.', '', {
      title: `Reject ${item.title}?`,
      description: 'It won’t go live and the seller can’t send it again. Use Request changes if they can fix it.',
      placeholder: 'e.g. This device is reported on another seller’s listing.',
      confirmLabel: 'Reject listing',
      required: true,
    });
    if (!reason) return false;
    return run(() => listingReviewApi.turnDown(item.id, reason), 'Listing rejected', 'The seller has been told why.', 'rejected');
  };

  return { busy, approve, requestChanges, turnDown };
}

/* ---------------- Small bits ---------------- */

/** Icon tile + Title 2 + one line, for sections inside a panel. */
export function SectionTitle({ icon, title, description }: { icon: ReactNode; title: string; description?: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-blue-tint text-blue-brand">{icon}</span>
      <div className="min-w-0">
        <h3 className="text-[19px] font-medium tracking-[-0.01em] text-ink">{title}</h3>
        {description ? <p className="text-[14px] text-slate">{description}</p> : null}
      </div>
    </div>
  );
}

/** The last decision on a listing that's no longer waiting: what, who, when, and what the seller read. */
export function DecisionNote({ item }: { item: ReviewListing }) {
  const last = item.reviews[0];
  if (item.status === 'pending' || (!last && !item.rejection_reason)) return null;
  const sentBack = item.status === 'rejected' && !item.rejection_final;
  const tint = item.status !== 'rejected' ? 'ok' : sentBack ? 'warn' : 'danger';
  const title = [
    last ? DECISION_TEXT[last.decision] : listingStatus(item.status, item.rejection_final).text,
    last?.by ? `by ${last.by}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Note tone={tint} title={last?.decided_at ? `${title} · ${friendlyTime(last.decided_at)}` : title}>
      {item.status === 'rejected' && item.rejection_reason ? <>“{item.rejection_reason}”</> : null}
      {sentBack ? (
        <span className="mt-1 block text-[13px] text-slate">It comes back to Waiting when the seller sends the fix.</span>
      ) : null}
    </Note>
  );
}
