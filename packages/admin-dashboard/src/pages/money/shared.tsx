import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Badge, type Tone } from '@/components/shared';
import { Chip } from '@/components/SellerApplicationPanel';
import { TINTS, type Tint } from '@/lib/nav';
import { cn } from '@/lib/utils';

/*
 * Pieces shared by the Payouts & escrow pages (design guide: section cards, key/value rows,
 * the timeline, tinted chips). Everything they show comes from /admin/money.
 */

const TZ = 'Africa/Lagos';
const lagosDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ });

/** "Today · 6:00 pm", "Yesterday · 9:05 am", "Nov 24 · 6:00 pm" (year only when it isn't this one). */
export function shortWhen(iso: string | null | undefined) {
  if (!iso) return '—';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ }).toLowerCase();
  const day = lagosDay(d);
  if (day === lagosDay(new Date())) return `Today · ${time}`;
  if (day === lagosDay(new Date(Date.now() - 86_400_000))) return `Yesterday · ${time}`;
  const sameYear = day.slice(0, 4) === lagosDay(new Date()).slice(0, 4);
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: TZ })} · ${time}`;
}

/** "Today, 6:00 pm" / "Tomorrow, 6:00 pm" / "Dec 4, 6:00 pm" for a run time. */
export function runWhen(iso: string) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ }).toLowerCase();
  const day = lagosDay(d);
  if (day === lagosDay(new Date())) return `Today, ${time}`;
  if (day === lagosDay(new Date(Date.now() + 86_400_000))) return `Tomorrow, ${time}`;
  if (day === lagosDay(new Date(Date.now() - 86_400_000))) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TZ })}, ${time}`;
}

/** "6:00 pm" from the run hour (Lagos). */
export const hourWords = (h: number) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? 'am' : 'pm'}`;

/** −₦26,000 (minus sign, not a hyphen). */
export const minus = (text: string) => `−${text}`;

/* ---------------- Chips ---------------- */

export type ChipTone = Tone | 'violet';

/** Status chip (tint + dark text). Violet is Seller · Refunded. */
export function MoneyChip({ tone, children, className }: { tone: ChipTone; children: ReactNode; className?: string }) {
  if (tone !== 'violet') {
    return (
      <span className={className}>
        <Chip tone={tone}>{children}</Chip>
      </span>
    );
  }
  return (
    <Badge tone="neutral" className={cn('h-[30px] rounded-[9px] bg-[#F5F2FF] px-2.5 text-[13px] font-medium text-[#7C68E8]', className)}>
      {children}
    </Badge>
  );
}

/** A refund's status chip (Seller · Refunded is violet). */
export const REFUND_STATUS: Record<'waiting' | 'processing' | 'done' | 'failed', { text: string; tone: ChipTone }> = {
  waiting: { text: 'Waiting for item', tone: 'warn' },
  processing: { text: 'Processing', tone: 'info' },
  done: { text: 'Refunded', tone: 'violet' },
  failed: { text: 'Failed', tone: 'danger' },
};

/** Icon in a soft tinted tile (section cards, header cards). */
export function IconTile({ icon: Icon, tint, size = 'md' }: { icon: LucideIcon; tint: Tint; size?: 'md' | 'lg' }) {
  const t = TINTS[tint];
  return (
    <span
      aria-hidden
      className={cn('grid shrink-0 place-items-center', size === 'lg' ? 'size-20 rounded-[18px]' : 'size-10 rounded-[12px]')}
      style={{ backgroundColor: t.bg, color: t.fg }}
    >
      <Icon className={size === 'lg' ? 'size-8' : 'size-5'} strokeWidth={1.8} />
    </span>
  );
}

/* ---------------- Key / value rows ---------------- */

export function KvList({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn('flex flex-col', className)}>{children}</dl>;
}

/** One row: label left (Slate), value right (Ink). */
export function Kv({ k, children, strong }: { k: string; children: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-line px-6 py-3.5 last:border-0">
      <dt className="shrink-0 text-[14px] text-slate">{k}</dt>
      <dd
        className={cn(
          'min-w-0 text-right text-[14px] tabular-nums',
          strong ? 'text-[16px] font-medium text-ink' : 'font-medium text-ink'
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/* ---------------- Timeline ---------------- */

export type TimelineStep = { label: string; sub: string | null; at: string | null; state: 'done' | 'current' | 'upcoming' | 'failed' };

/**
 * Design guide › Timeline: green filled dots for done, blue ring for the current step (blue text),
 * faint ring for what's still to come; red for a step that failed.
 */
export function Timeline({ steps }: { steps: TimelineStep[] }) {
  return (
    <ol className="px-6 py-5">
      {steps.map((s, i) => {
        const last = i === steps.length - 1;
        const nextDone = !last && (steps[i + 1].state === 'done' || steps[i + 1].state === 'failed');
        return (
          <li key={`${s.label}-${i}`} className="relative flex gap-3 pb-5 last:pb-0">
            {!last ? (
              <span
                aria-hidden
                className={cn('absolute left-[5px] top-4 h-[calc(100%-8px)] w-0.5', nextDone ? 'bg-[#2E9E5E]' : 'bg-line')}
              />
            ) : null}
            <span
              aria-hidden
              className={cn(
                'relative mt-1 size-3 shrink-0 rounded-full',
                s.state === 'done' && 'bg-[#2E9E5E]',
                s.state === 'failed' && 'bg-[#D9536A]',
                s.state === 'current' && 'border-2 border-blue-brand bg-white',
                s.state === 'upcoming' && 'border-2 border-line bg-white'
              )}
            />
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <div className="min-w-0">
                <p
                  className={cn(
                    'text-[14px] font-medium',
                    s.state === 'current' ? 'text-blue-press' : s.state === 'failed' ? 'text-[#D9536A]' : s.state === 'upcoming' ? 'text-slate' : 'text-ink'
                  )}
                >
                  {s.label}
                  <span className="sr-only">
                    {s.state === 'done' ? ' (done)' : s.state === 'current' ? ' (now)' : s.state === 'failed' ? ' (failed)' : ' (still to come)'}
                  </span>
                </p>
                {s.sub ? <p className="mt-0.5 break-words text-[13px] text-slate">{s.sub}</p> : null}
              </div>
              <span className="shrink-0 text-[13px] text-slate tabular-nums">
                {s.at ? shortWhen(s.at) : s.state === 'current' ? 'Now' : ''}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/* ---------------- Read-only switches and "needs a decision" ---------------- */

/** A switch that shows today's setting and can't be changed here (design guide › Toggle). */
export function ReadOnlySwitch({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      role="switch"
      aria-checked={on}
      aria-disabled
      aria-label={label}
      className={cn('relative inline-flex h-7 w-12 shrink-0 cursor-not-allowed rounded-full opacity-80', on ? 'bg-blue-brand' : 'bg-line')}
    >
      <span className={cn('absolute top-1 size-5 rounded-full bg-white shadow-sm', on ? 'left-6' : 'left-1')} />
    </span>
  );
}

/** The reason shown next to a disabled control: changing this needs the owner's sign-off. */
export function NeedsDecision({ children = 'Needs a decision' }: { children?: ReactNode }) {
  return <span className="text-[13px] text-[#DB7A2E]">{children}</span>;
}

/* ---------------- Loading one thing ---------------- */

/** Loads `load()` when `key` changes; keeps what's on screen while it reloads. Stale answers are dropped. */
export function useLoad<T>(load: () => Promise<T>, key: string) {
  const ref = useRef(load);
  ref.current = load;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    ref
      .current()
      .then(d => live && setData(d))
      .catch(e => live && setError(e))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [key, attempt]);
  return { data, error, loading, retry: () => setAttempt(a => a + 1) };
}

/** Table cell classes (same as Users and Team tables). */
export const th = 'px-3 py-3 text-[13px] font-medium uppercase tracking-[0.04em] text-slate';
export const td = 'px-3 py-3.5 align-middle';
/** Amount cells never wrap ("+₦40,000" stays on one line). */
export const num = 'whitespace-nowrap text-right tabular-nums';
