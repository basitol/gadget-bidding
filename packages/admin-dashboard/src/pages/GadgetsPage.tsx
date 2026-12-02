import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Columns2, ListChecks, Search } from 'lucide-react';
import { REVIEW_CHECKLIST } from '@gadget-bidding/shared';
import { ListingAdditionsCard } from '@/components/ListingAdditionsCard';
import { Seo } from '@/components/Seo';
import { Chip, Note, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { ErrorAlert } from '@/components/shared';
import { DueLine, TargetSummary } from '@/components/reviewTargets';
import { PageLoadError, usePageStatus } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { useAccess } from '@/lib/access';
import { ago } from '@/lib/format';
import { listingReviewApi, type QueueRow, type QueueSummary, type QueueTab, type ReviewListing } from '@/lib/listingReviewApi';
import { mediaUrl } from '@/lib/media';
import { cn } from '@/lib/utils';
import { SegmentedTabs, Thumb, errorText, num, primary } from './people/shared';
import {
  CHECK_TEXT,
  CompareTable,
  DECISION_TEXT,
  DecisionNote,
  PhotoGrid,
  ReasonPicker,
  SectionTitle,
  listingStatus,
  useReviewDecisions,
} from './listing-review/parts';

const TABS: { key: Exclude<QueueTab, 'all'>; label: string; empty: string }[] = [
  { key: 'pending', label: 'Waiting', empty: 'Nothing is waiting. Every listing sent so far has been checked.' },
  { key: 'listed', label: 'Live', empty: 'No approved listings are live right now.' },
  { key: 'changes', label: 'Changes requested', empty: 'No listings are with their sellers for changes.' },
  { key: 'rejected', label: 'Rejected', empty: 'No listings have been rejected.' },
];
const isTab = (v: string | null): v is QueueTab => v === 'all' || TABS.some(t => t.key === v);

const plural = (n: number, one: string, many: string) => `${num(n)} ${n === 1 ? one : many}`;

/** The line under a listing in the queue: when it came in, or who decided and when. */
const whenLine = (row: QueueRow, now: number) => {
  if (row.status === 'pending') return ago(row.queued_at, now);
  const d = row.last_decision;
  return d?.decided_at ? `${DECISION_TEXT[d.decision]} ${ago(d.decided_at, now).toLowerCase()}` : ago(row.queued_at, now);
};

function QueueItem({ row, selected, now, onOpen }: { row: QueueRow; selected: boolean; now: number; onOpen: () => void }) {
  const waiting = row.status === 'pending';
  const status = listingStatus(row.status, row.rejection_final);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'flex w-full items-center gap-3 rounded-[18px] border p-3 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-blue-brand',
          selected ? 'border-blue-brand bg-blue-tint' : 'border-line bg-white/90 hover:bg-fill'
        )}
      >
        <Thumb src={row.image ? mediaUrl(row.image) : null} alt="" />
        <span className="min-w-0 flex-1">
          <span className="flex items-start gap-2">
            <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-ink">{row.title}</span>
            {waiting ? <DueLine timing={row.review} now={now} className="shrink-0" /> : null}
          </span>
          <span className="mt-0.5 block truncate text-[13px] text-slate">
            {[row.seller?.name, whenLine(row, now)].filter(Boolean).join(' · ')}
          </span>
          <span className={cn('mt-0.5 block truncate text-[13px]', waiting ? CHECK_TEXT[row.top_check.tone] : 'text-slate')}>
            {waiting ? row.top_check.text : status.text}
          </span>
        </span>
      </button>
    </li>
  );
}

/**
 * Listing review: nothing goes live until it's checked here. The queue on the left (oldest first while
 * waiting), the listing on the right with the automatic checks we run, the reviewer checklist and the
 * three decisions. ?gadget=<id> opens one (Overview and My tasks link here); /gadgets/:id is the full page.
 */
export function GadgetsPage() {
  const searchId = useId();
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get('status');
  const search = params.get('search') ?? '';
  // A search without a tab looks through every listing (links from Search).
  const status: QueueTab = isTab(rawStatus) ? rawStatus : search ? 'all' : 'pending';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const openId = params.get('gadget');

  const [query, setQuery] = useState(search);
  const [rows, setRows] = useState<QueueRow[] | null>(null);
  const [rowsFor, setRowsFor] = useState('');
  const listKey = `${status}|${search}|${page}`;
  const [summary, setSummary] = useState<QueueSummary | null>(null);
  const [paging, setPaging] = useState({ total: 0, totalPages: 1, limit: 8 });
  const [error, setError] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [now, setNow] = useState(Date.now());
  const panelRef = useRef<HTMLDivElement>(null);

  const patch = useCallback(
    (changes: Record<string, string | null>, replace = false) => {
      setParams(
        prev => {
          const next = new URLSearchParams(prev);
          Object.entries(changes).forEach(([k, v]) => (v == null || v === '' ? next.delete(k) : next.set(k, v)));
          return next;
        },
        { replace }
      );
    },
    [setParams]
  );

  const load = useCallback(() => {
    setError('');
    return listingReviewApi
      .queue({ status, search, page })
      .then(r => {
        setRows(r.data);
        setRowsFor(`${status}|${search}|${page}`);
        setSummary(r.summary);
        setNow(Date.now());
        setPaging({
          total: r.pagination?.total ?? r.data.length,
          totalPages: r.pagination?.totalPages ?? r.pagination?.total_pages ?? 1,
          limit: r.pagination?.limit ?? 8,
        });
      })
      .catch(err => {
        setRows(prev => {
          if (prev === null) setFailure(err);
          return prev ?? [];
        });
        setError(errorText(err));
      });
  }, [status, search, page]);

  useEffect(() => {
    setRows(null);
    load();
  }, [load]);

  // Ages tick, and the queue refreshes, every minute.
  useEffect(() => {
    const t = window.setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === 'visible') load();
    }, 60_000);
    return () => window.clearInterval(t);
  }, [load]);

  // Search as you type, a moment after the last key.
  useEffect(() => {
    if (query.trim() === search) return;
    const t = window.setTimeout(() => patch({ search: query.trim() || null, page: null, gadget: null }, true), 300);
    return () => window.clearTimeout(t);
  }, [query, search, patch]);

  const current = rowsFor === listKey;
  // Nothing open yet: open the first in this tab (the oldest while waiting).
  useEffect(() => {
    if (openId || !current || !rows?.length) return;
    patch({ gadget: rows[0].id }, true);
  }, [rows, current, openId, patch]);

  const open = (id: string) => {
    patch({ gadget: id });
    if (window.innerWidth < 1024) window.setTimeout(() => panelRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
  };

  usePageStatus(rows === null && !failure ? 'Loading' : null);

  if (failure && !summary) {
    return (
      <div className="pb-16 pt-1">
        <PageLoadError
          area="LST"
          title="We couldn’t load listing review"
          error={failure}
          onRetry={() => {
            setFailure(null);
            setRows(null);
            load();
          }}
        />
      </div>
    );
  }

  const counts = summary?.counts;
  const waiting = counts?.pending ?? 0;
  const tab = TABS.find(t => t.key === status);
  const from = paging.total ? (page - 1) * paging.limit + 1 : 0;
  const to = Math.min(page * paging.limit, paging.total);

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Listing review" description="Check new listings before they go live." path="/gadgets" noindex />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-[30px] font-medium leading-tight tracking-[-0.02em] text-ink">Listing review</h1>
          <p className="mt-1.5 text-[15px] leading-6 text-slate">
            Nothing goes live until it’s checked here.{' '}
            {summary ? (
              <>
                <span className="font-medium text-ink">{plural(waiting, 'waiting', 'waiting')}</span>
                {summary.oldest_waiting_at ? ` · oldest ${ago(summary.oldest_waiting_at, now).toLowerCase()}` : ''}
              </>
            ) : null}
          </p>
          <TargetSummary summary={summary?.target} className="mt-2" />
        </div>
        {summary ? (
          <div className="flex flex-wrap gap-2">
            <Chip tone="ok">{num(summary.approved_today)} approved today</Chip>
            <span title="From sent to decided, last 7 days">
              <Chip tone="neutral">
                {summary.avg_review_minutes != null ? `Avg. review ${num(summary.avg_review_minutes)} min` : 'Avg. review: no timed reviews yet'}
              </Chip>
            </span>
          </div>
        ) : null}
      </div>

      <ErrorAlert>{error}</ErrorAlert>
      <ListingAdditionsCard />

      <div className="flex flex-wrap items-center gap-3">
        <SegmentedTabs
          label="Listings by status"
          active={status}
          items={[
            ...TABS.map(t => ({
              key: t.key as QueueTab,
              label: t.label,
              count: counts ? counts[t.key] : null,
              to: `/gadgets?status=${t.key}${search ? `&search=${encodeURIComponent(search)}` : ''}`,
            })),
            ...(status === 'all' ? [{ key: 'all' as QueueTab, label: 'All results', to: `/gadgets?status=all&search=${encodeURIComponent(search)}` }] : []),
          ]}
        />
        <div className="relative ml-auto w-full sm:w-72">
          <Label htmlFor={searchId} className="sr-only">
            Search listings
          </Label>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
          <Input
            id={searchId}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search item, seller or IMEI"
            className="h-10 rounded-[12px] border-line bg-white pl-9 text-[14px] placeholder:text-faint"
          />
        </div>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          {rows === null || !current ? (
            <ul className="flex flex-col gap-3" aria-busy aria-label="Loading">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-[84px] rounded-[18px]" />
              ))}
            </ul>
          ) : rows.length === 0 ? (
            <p className="rounded-[18px] border border-line bg-white/90 px-4 py-6 text-center text-[14px] text-slate">
              {search ? `Nothing found for “${search}”.` : tab?.empty ?? 'Nothing here.'}
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {rows.map(r => (
                <QueueItem key={r.id} row={r} now={now} selected={r.id === openId} onOpen={() => open(r.id)} />
              ))}
            </ul>
          )}
          {paging.total > 0 ? (
            <div className="flex items-center gap-2 px-1">
              <span className="flex-1 text-[13px] text-slate">
                Showing {from}–{to} of {num(paging.total)}
              </span>
              <Button
                variant="outline"
                aria-label="Previous page"
                disabled={page <= 1}
                onClick={() => patch({ page: page - 1 > 1 ? String(page - 1) : null, gadget: null })}
                className="size-9 rounded-[10px] border-line bg-white p-0 text-ink hover:bg-fill disabled:text-faint"
              >
                <ChevronLeft className="size-4" aria-hidden />
              </Button>
              <Button
                variant="outline"
                aria-label="Next page"
                disabled={page >= paging.totalPages}
                onClick={() => patch({ page: String(page + 1), gadget: null })}
                className="size-9 rounded-[10px] border-line bg-white p-0 text-ink hover:bg-fill disabled:text-faint"
              >
                <ChevronRight className="size-4" aria-hidden />
              </Button>
            </div>
          ) : null}
        </div>

        <div ref={panelRef} className="min-w-0 scroll-mt-4">
          {openId ? (
            <ReviewPanel
              key={openId}
              id={openId}
              onDecided={() => {
                patch({ gadget: null }, true);
                load();
              }}
            />
          ) : rows && rows.length === 0 ? null : (
            <Skeleton className="h-[520px] rounded-[24px]" />
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------- The listing on the right ---------------- */

function ReviewPanel({ id, onDecided }: { id: string; onDecided: () => void }) {
  const [item, setItem] = useState<ReviewListing | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const [ticked, setTicked] = useState<string[]>([]);
  const [reasons, setReasons] = useState<string[]>([]);
  const decisions = useReviewDecisions(onDecided);
  const canDecide = useAccess().can('listings', 'manage');

  const load = useCallback(() => {
    setFailed(null);
    listingReviewApi
      .get(id)
      .then(r => setItem(r.data))
      .catch(setFailed);
  }, [id]);
  useEffect(load, [load]);

  if (!item) {
    return failed ? (
      <section className="gb-elev flex flex-col items-start gap-3 rounded-[24px] border border-white/80 bg-white/90 p-6" role="alert">
        <p className="text-[14px] text-ink">
          We couldn’t load this listing. <span className="text-slate">{errorText(failed)}</span>
        </p>
        <Button variant="outline" className={secondary} onClick={load}>
          Try again
        </Button>
      </section>
    ) : (
      <Skeleton className="h-[520px] rounded-[24px]" />
    );
  }

  const status = listingStatus(item.status, item.rejection_final);
  const waiting = item.status === 'pending';
  const h = item.seller_history;
  const allTicked = REVIEW_CHECKLIST.every(c => ticked.includes(c.key));
  const toggle = (list: string[], key: string) => (list.includes(key) ? list.filter(k => k !== key) : [...list, key]);
  const byline = [
    h?.name ?? item.seller?.full_name,
    h?.kyb_status === 'approved' ? 'KYB approved' : h ? 'KYB not approved' : null,
    h ? (h.other_listings === 0 ? 'first listing' : `${num(h.other_listings)} other listings`) : null,
  ].filter(Boolean);

  return (
    <section
      aria-labelledby={`review-${item.id}`}
      className="gb-elev flex flex-col gap-8 rounded-[24px] border border-white/80 bg-white/90 p-6"
    >
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 id={`review-${item.id}`} className="text-[24px] font-medium leading-tight tracking-[-0.02em] text-ink">
            <Link
              to={`/gadgets/${item.id}`}
              className="rounded hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
              title="Open the full page"
            >
              {item.title}
            </Link>
          </h2>
          <p className="mt-1 text-[14px] text-slate">
            by{' '}
            {byline.map((b, i) => (
              <span key={b} className={cn(i === 0 && 'text-ink', b === 'KYB approved' && 'text-[#2E9E5E]')}>
                {i ? ' · ' : ''}
                {b}
              </span>
            ))}
          </p>
        </div>
        <Chip tone={status.tone}>{status.text}</Chip>
      </header>

      {item.duplicate ? (
        <Note tone="danger" title="This IMEI or serial is on another seller’s listing or a recent sale">
          Check it’s really theirs before approving. The full page lists where else it appears.
        </Note>
      ) : null}
      <DecisionNote item={item} />

      <PhotoGrid item={item} />

      <div className="flex flex-col gap-4">
        <SectionTitle icon={<Columns2 className="size-5" aria-hidden />} title="Seller says vs. our checks" />
        <CompareTable rows={item.compare} />
      </div>

      {waiting && !canDecide ? (
        <Note tone="info" title="Your role can see listings but not decide on them">
          Ask a Super admin if you need to approve or send back listings.
        </Note>
      ) : waiting ? (
        <>
          <fieldset className="flex flex-col gap-4">
            <legend className="mb-4">
              <SectionTitle icon={<ListChecks className="size-5" aria-hidden />} title="Reviewer checklist" />
            </legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {REVIEW_CHECKLIST.map(c => {
                const on = ticked.includes(c.key);
                const cid = `${item.id}-${c.key}`;
                return (
                  <label
                    key={c.key}
                    htmlFor={cid}
                    className={cn(
                      'flex min-h-[52px] cursor-pointer items-center gap-3 rounded-[14px] border px-4 py-3 text-[14px] text-ink transition-colors duration-150',
                      on ? 'border-blue-brand bg-blue-tint' : 'border-line bg-white hover:bg-fill'
                    )}
                  >
                    <Checkbox
                      id={cid}
                      checked={on}
                      onCheckedChange={() => setTicked(t => toggle(t, c.key))}
                      className="size-5 rounded-[6px] border-line bg-white data-checked:border-blue-brand data-checked:bg-blue-brand"
                    />
                    {c.label}
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="flex flex-col gap-3">
            <p className="text-[14px] font-medium text-ink">If requesting changes, tell the seller why</p>
            <ReasonPicker selected={reasons} onToggle={k => setReasons(r => toggle(r, k))} disabled={decisions.busy} />
          </div>

          <footer className="flex flex-col gap-2 border-t border-line pt-5">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="outline" className={redOutline} disabled={decisions.busy} onClick={() => decisions.turnDown(item)}>
                Reject listing
              </Button>
              <Button
                variant="outline"
                className={secondary}
                disabled={decisions.busy}
                onClick={() => decisions.requestChanges(item, reasons)}
              >
                Request changes{reasons.length ? ` (${reasons.length})` : ''}
              </Button>
              <Button
                className={primary}
                disabled={decisions.busy || !allTicked}
                onClick={() => decisions.approve(item, ticked, false)}
              >
                {decisions.busy ? 'Saving…' : 'Approve & go live'}
              </Button>
            </div>
            {!allTicked ? (
              <p className="text-right text-[13px] text-slate">
                Tick all {REVIEW_CHECKLIST.length} checks to approve ({ticked.length} of {REVIEW_CHECKLIST.length} done).
              </p>
            ) : null}
          </footer>
        </>
      ) : item.auction ? (
        <div>
          <Link
            to={`/auctions/${item.auction.id}`}
            className="inline-flex h-10 items-center rounded-[10px] border border-line bg-white px-4 text-[14px] font-medium text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
          >
            Open the auction
          </Link>
        </div>
      ) : null}
    </section>
  );
}
