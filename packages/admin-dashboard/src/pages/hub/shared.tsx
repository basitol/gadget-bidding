import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { Chip } from '@/components/SellerApplicationPanel';
import { TintChip } from '@/pages/people/shared';
import { PillIndicator, useTabIndicator } from '@/components/tabs';
import { Icon3d, type Icon3dName } from '@/components/shell/Icon3d';
import { thumbUrl } from '@/lib/media';
import { cn } from '@/lib/utils';
import type { HubTone } from '@/lib/hubApi';

/** The hub's pages, as the pill sub-nav (design guide › Layout: pill sub-nav between sibling pages). */
const HUB_PAGES = [
  { to: '/backoffice', label: 'Check in / out' },
  { to: '/backoffice/stock', label: 'Hub stock' },
  { to: '/backoffice/riders', label: 'Riders & deliveries' },
  { to: '/backoffice/queue', label: 'Inspection queue' },
];

export function HubNav() {
  return (
    <nav aria-label="Inspection hub pages" className="mb-6 flex flex-wrap gap-2">
      {HUB_PAGES.map(p => (
        <NavLink
          key={p.to}
          to={p.to}
          end
          className={({ isActive }) =>
            cn(
              'h-9 rounded-full px-4 text-[14px] font-medium leading-9 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
              isActive ? 'bg-ink text-white' : 'bg-white text-slate ring-1 ring-line hover:text-ink'
            )
          }
        >
          {p.label}
        </NavLink>
      ))}
    </nav>
  );
}

/** A status chip in the hub's tones (violet = refunds / seller). */
export function ToneChip({ tone, children }: { tone: HubTone; children: ReactNode }) {
  return tone === 'violet' ? <TintChip tone="violet">{children}</TintChip> : <Chip tone={tone}>{children}</Chip>;
}

/** Item photo (radius 12, Fill behind); the box icon when there's no photo. */
export function ItemThumb({ src, alt, size = 48 }: { src: string | null | undefined; alt: string; size?: 40 | 48 | 80 }) {
  const box = size === 80 ? 'size-20 rounded-[18px]' : size === 40 ? 'size-10 rounded-[12px]' : 'size-12 rounded-[12px]';
  return (
    <span className={cn('grid shrink-0 place-items-center overflow-hidden bg-fill', box)}>
      {src ? (
        <img src={thumbUrl(src, size)} alt={alt} className="size-full object-cover" loading="lazy" />
      ) : (
        <Icon3d name="phonecheck" size={size === 80 ? 40 : 24} />
      )}
    </span>
  );
}

/** Section card body: icon tile, Title 2, one line, then content (design guide › Cards). */
export function Card({
  icon,
  title,
  description,
  right,
  children,
  className,
  tint = 'bg-fill',
}: {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** The icon tile's background. */
  tint?: string;
}) {
  return (
    <section className={cn('gb-elev overflow-hidden rounded-[24px] border border-white/80 bg-white/90', className)}>
      <header className="flex flex-wrap items-center gap-3 border-b border-line px-6 py-4">
        <span className={cn('grid size-10 shrink-0 place-items-center rounded-[12px]', tint)}>{icon}</span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[19px] font-medium tracking-[-0.01em] text-ink">{title}</h2>
          {description ? <p className="mt-0.5 text-[14px] text-slate">{description}</p> : null}
        </div>
        {right ? <div className="ml-auto flex flex-wrap items-center gap-2">{right}</div> : null}
      </header>
      {children}
    </section>
  );
}

/** Stat card with an optional status chip (design guide › Cards › Stat card). */
export function InfoCard({
  icon,
  label,
  value,
  caption,
  chip,
}: {
  icon: Icon3dName;
  label: string;
  value: ReactNode;
  caption: ReactNode;
  chip?: ReactNode;
}) {
  return (
    <div className="gb-elev flex min-w-0 flex-col rounded-[20px] border border-white/80 bg-white p-4">
      <span className="flex items-center gap-2.5">
        <span className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-fill">
          <Icon3d name={icon} size={26} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-slate">{label}</span>
        {chip}
      </span>
      <span className="mt-4 truncate text-[26px] font-medium leading-tight tracking-[-0.02em] text-ink tabular-nums">{value}</span>
      <span className="mt-1.5 truncate text-[13px] text-slate">{caption}</span>
    </div>
  );
}

/** Segmented tabs held in the page (a Fill tray, one white pill that slides). */
export function LocalTabs<K extends string>({
  label,
  items,
  active,
  onSelect,
}: {
  label: string;
  items: { key: K; label: string; count?: number }[];
  active: K;
  onSelect: (key: K) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useTabIndicator(bar, active, `local:${label}`);
  return (
    <div
      ref={bar}
      role="tablist"
      aria-label={label}
      className="relative inline-flex max-w-full flex-wrap gap-1 self-start rounded-[18px] border border-line bg-fill p-1"
    >
      <PillIndicator />
      {items.map(t => {
        const on = t.key === active;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onSelect(t.key)}
            className={cn(
              'relative flex h-10 items-center gap-2 rounded-[14px] px-4 text-[15px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
              on ? 'text-ink' : 'text-slate hover:text-ink'
            )}
          >
            {t.label}
            {t.count != null ? (
              <span
                className={cn(
                  'grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-[13px] leading-none tabular-nums',
                  on ? 'bg-blue-brand text-white' : 'bg-line text-slate'
                )}
              >
                {t.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** Loads once and again on reload(); keeps what it had while reloading. */
export function useLoad<T>(load: () => Promise<{ data: T }>, key = '') {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    loadRef
      .current()
      .then(r => live && setData(r.data))
      .catch(e => live && setError(e))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [key, attempt]);
  const reload = useCallback(() => setAttempt(a => a + 1), []);
  return { data, error, loading, reload, setData };
}

const TZ = 'Africa/Lagos';
/** "Nov 24, 9:12 pm" */
export const shortWhen = (iso: string | null | undefined) =>
  iso
    ? `${new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TZ })}, ${new Date(iso)
        .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ })
        .toLowerCase()}`
    : '—';
/** "Nov 24" */
export const dayOnly = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TZ }) : '—';

/** Plain words for an API error. */
export const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');
