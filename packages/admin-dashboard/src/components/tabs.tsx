import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';

/*
 * The one tab bar in the admin (design guide › Chips, toggles & tabs): underlined, Blue 500 line and Ink
 * text on the open tab, Muted on the rest, a count when it helps. The line slides to the selected tab
 * (design guide › Motion: tabs, 250ms, ease-out to enter). Tab bars that change the address
 * (Users › Buyers / Sellers / Suspended) are built again on every switch, so the last position is kept
 * by name and the line glides on from there. With reduce motion on it simply moves.
 *
 * Pages in the same area (Money, Team, Hub) are a different thing: the pill sub-nav in the shell.
 */

/** Where the indicator itself sits inside the bar. */
type Geo = { x: number; y: number; w: number; h: number };

const lastGeo = new Map<string, Geo>();
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const LINE = 2;

const reduceMotion = () =>
  typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const same = (a: Geo, b: Geo) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

const frame = (g: Geo): Keyframe => ({
  transform: `translate(${g.x}px, ${g.y}px)`,
  width: `${g.w}px`,
  height: `${g.h}px`,
});

/** Where the indicator is on screen right now, mid-slide included. */
function readGeo(ind: HTMLElement): Geo | null {
  const cs = getComputedStyle(ind);
  const w = parseFloat(cs.width);
  if (!w) return null;
  const m = new DOMMatrixReadOnly(cs.transform === 'none' ? undefined : cs.transform);
  return { x: m.m41, y: m.m42, w, h: parseFloat(cs.height) };
}

/**
 * Moves the bar's indicator (the element marked data-tab-indicator) to the tab with aria-selected="true".
 * `remember` names the tab bar so the position outlives the page being rebuilt.
 */
export function useTabIndicator(bar: RefObject<HTMLElement | null>, active: string, remember?: string) {
  const current = useRef<Geo | null>(null);

  useLayoutEffect(() => {
    const el = bar.current;
    const ind = el?.querySelector<HTMLElement>(':scope > [data-tab-indicator]');
    if (!el || !ind) return;
    const line = ind.dataset.tabIndicator === 'line';

    const measure = (): Geo | null => {
      const tab = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!tab) return null;
      const { offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h } = tab;
      return line ? { x, y: y + h - LINE, w, h: LINE } : { x, y, w, h };
    };
    const place = (g: Geo | null) => {
      ind.style.visibility = g ? '' : 'hidden';
      if (!g) return;
      Object.assign(ind.style, frame(g));
    };
    const save = (g: Geo) => {
      current.current = g;
      if (remember) lastGeo.set(remember, g);
    };

    let target = measure();
    const from = current.current ?? (remember ? lastGeo.get(remember) : undefined);
    place(target);
    let anim: Animation | null = null;
    if (target && from && !same(from, target) && !reduceMotion() && typeof ind.animate === 'function') {
      anim = ind.animate([frame(from), frame(target)], { duration: 250, easing: EASE });
    }
    if (target) save(target);

    // Fonts loading, counts arriving or the window resizing move the tabs: follow without sliding.
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            const g = measure();
            if (!g || (target && same(target, g))) return;
            target = g;
            if (anim && anim.playState === 'running') {
              // Mid-slide (counts arriving widen a tab): aim the slide at the new spot from where it is now.
              const now = readGeo(ind);
              anim.cancel();
              place(g);
              anim = now ? ind.animate([frame(now), frame(g)], { duration: 200, easing: EASE }) : null;
            } else {
              place(g);
            }
            save(g);
          });
    ro?.observe(el);
    el.querySelectorAll(':scope > [role="tab"]').forEach(t => ro?.observe(t));

    return () => {
      ro?.disconnect();
      if (anim && anim.playState === 'running') {
        // Stopped mid-slide (another click, or the bar being rebuilt): carry on from where it is now.
        const now = readGeo(ind);
        if (now) save(now);
        anim.cancel();
      }
    };
  }, [bar, active, remember]);
}

/** The 2px Blue 500 line under the selected tab. */
function UnderlineIndicator() {
  return <span aria-hidden data-tab-indicator="line" className="pointer-events-none absolute left-0 top-0 bg-blue-brand" />;
}

export type TabItem<K extends string> = {
  key: K;
  label: string;
  /** Shown in a small chip after the label; null while it loads. */
  count?: number | null;
  /** Set when the tab has its own address (it becomes a link). */
  to?: string;
};

/**
 * The admin tab bar. Tabs with `to` are links (the tab lives in the address); the rest call `onSelect`.
 * `right` sits at the end of the bar on the same line (a search box, say).
 */
export function TabBar<K extends string>({
  label,
  items,
  active,
  onSelect,
  idBase,
  right,
  className,
}: {
  /** Read out for the tab list ("Listings by status"). */
  label: string;
  items: TabItem<K>[];
  active: K;
  onSelect?: (key: K) => void;
  /** Set when the tabs control panels on this page (ids for aria-controls). */
  idBase?: string;
  right?: ReactNode;
  className?: string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useTabIndicator(bar, active, `tabs:${label}`);
  return (
    <div className={cn('flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-line', className)}>
      <div ref={bar} role="tablist" aria-label={label} className="relative -mb-px flex min-w-0 flex-wrap gap-x-8">
        <UnderlineIndicator />
        {items.map(t => {
          const on = t.key === active;
          // The blue line is drawn by UnderlineIndicator so it can slide; each tab keeps a clear border for spacing.
          const cls = cn(
            'flex h-11 items-center gap-2 border-b-2 border-transparent text-[16px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
            on ? 'text-ink' : 'text-hint hover:text-ink'
          );
          const inner = (
            <>
              {t.label}
              {t.count != null ? (
                <span
                  className={cn(
                    'rounded-[8px] px-1.5 text-[13px] leading-5 tabular-nums transition-colors duration-150',
                    on ? 'bg-blue-tint text-blue-press' : 'bg-fill text-slate'
                  )}
                >
                  {Number(t.count).toLocaleString('en-NG')}
                </span>
              ) : null}
            </>
          );
          return t.to ? (
            <Link key={t.key} to={t.to} role="tab" aria-selected={on} className={cls}>
              {inner}
            </Link>
          ) : (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={idBase ? `${idBase}-tab-${t.key}` : undefined}
              aria-controls={idBase && on ? `${idBase}-panel-${t.key}` : undefined}
              aria-selected={on}
              onClick={() => onSelect?.(t.key)}
              className={cls}
            >
              {inner}
            </button>
          );
        })}
      </div>
      {right ? <div className="ml-auto pb-2">{right}</div> : null}
    </div>
  );
}
