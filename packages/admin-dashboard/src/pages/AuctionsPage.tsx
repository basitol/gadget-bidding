import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { TabBar } from '@/components/tabs';
import { Link, useSearchParams } from 'react-router-dom';
import { Gavel, Search, Zap } from 'lucide-react';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { secondary } from '@/components/SellerApplicationPanel';
import { ErrorAlert, Pagination } from '@/components/shared';
import { PageLoadError, StatCardSkeleton, TableSkeleton, usePageStatus } from '@/components/states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ago, friendlyTime, money } from '@/lib/format';
import { liveAuctionsApi, type BidActivity, type BoardRow, type BoardStats, type BoardTab } from '@/lib/liveAuctionsApi';
import { mediaUrl } from '@/lib/media';
import { connectAdminSocket } from '@/lib/socket';
import { cn } from '@/lib/utils';
import { Avatar, EmptyRows, StatCard, Thumb, errorText, num, td, th } from './people/shared';
import { NEEDS_DECISION, PhaseChip, endingSoon, timeLeft, useNow } from './live-auctions/parts';

const TABS: { key: BoardTab; label: string; empty: string }[] = [
  { key: 'live', label: 'Live', empty: 'No auctions are running right now.' },
  { key: 'ending', label: 'Ending soon', empty: 'Nothing ends within the hour.' },
  { key: 'scheduled', label: 'Scheduled', empty: 'No auctions are waiting to start.' },
  { key: 'ended', label: 'Ended', empty: 'No auctions have ended yet.' },
];
const isTab = (v: string | null): v is BoardTab => TABS.some(t => t.key === v);

/** Board and bid feed refresh this often while the page is open (bids on rows on screen arrive at once). */
const REFRESH_MS = 15_000;

/**
 * Live auctions: what's running, the bids coming in, and each auction one click away. Read only apart
 * from Cancel on an auction's page; Pause needs a decision (see NEEDS_DECISION).
 */
export function AuctionsPage() {
  const searchId = useId();
  const [params, setParams] = useSearchParams();
  const tab: BoardTab = isTab(params.get('tab')) ? (params.get('tab') as BoardTab) : 'live';
  const search = params.get('search') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);

  const [query, setQuery] = useState(search);
  const [rows, setRows] = useState<BoardRow[] | null>(null);
  const [stats, setStats] = useState<BoardStats | null>(null);
  const [counts, setCounts] = useState<Record<BoardTab, number> | null>(null);
  const [paging, setPaging] = useState({ total: 0, totalPages: 1, limit: 10 });
  const [activity, setActivity] = useState<BidActivity[] | null>(null);
  const [error, setError] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [flash, setFlash] = useState<Record<string, number>>({});
  const now = useNow(1000);

  const patch = useCallback(
    (changes: Record<string, string | null>, replace = false) =>
      setParams(
        prev => {
          const next = new URLSearchParams(prev);
          Object.entries(changes).forEach(([k, v]) => (v == null || v === '' ? next.delete(k) : next.set(k, v)));
          return next;
        },
        { replace }
      ),
    [setParams]
  );

  const load = useCallback(() => {
    setError('');
    return Promise.all([
      liveAuctionsApi.board({ tab, search, page }).then(r => {
        setRows(r.data);
        setStats(r.stats);
        setCounts(r.counts);
        setPaging({
          total: r.pagination?.total ?? r.data.length,
          totalPages: r.pagination?.totalPages ?? r.pagination?.total_pages ?? 1,
          limit: r.pagination?.limit ?? 10,
        });
      }),
      liveAuctionsApi.activity().then(r => setActivity(r.data)),
    ]).catch(err => {
      setRows(prev => {
        if (prev === null) setFailure(err);
        return prev ?? [];
      });
      setError(errorText(err));
    });
  }, [tab, search, page]);

  useEffect(() => {
    setRows(null);
    load();
  }, [load]);

  useEffect(() => {
    const t = window.setInterval(() => document.visibilityState === 'visible' && load(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (query.trim() === search) return;
    const t = window.setTimeout(() => patch({ search: query.trim() || null, page: null }, true), 300);
    return () => window.clearTimeout(t);
  }, [query, search, patch]);

  // Running auctions on screen: price and bids update as bids land, and the row flashes.
  const liveKey = useMemo(() => (rows ?? []).filter(a => a.status === 'active').map(a => a.id).join(','), [rows]);
  useEffect(() => {
    const ids = liveKey ? liveKey.split(',') : [];
    if (!ids.length) return;
    const socket = connectAdminSocket();
    if (!socket) return;
    const join = () => ids.forEach(id => socket.emit('auction:join', id));
    if (socket.connected) join();
    socket.on('connect', join);
    const onBid = (data: { bid?: { auction_id?: string }; currentPrice?: number; totalBids?: number }) => {
      const id = data.bid?.auction_id;
      if (!id || !ids.includes(id)) return;
      setRows(prev =>
        (prev ?? []).map(a =>
          a.id === id ? { ...a, current_price: data.currentPrice ?? a.current_price, bids: data.totalBids || a.bids + 1 } : a
        )
      );
      setFlash(prev => ({ ...prev, [id]: (prev[id] || 0) + 1 }));
      liveAuctionsApi
        .activity()
        .then(r => setActivity(r.data))
        .catch(() => {});
    };
    socket.on('bid:placed', onBid);
    return () => {
      socket.off('connect', join);
      socket.off('bid:placed', onBid);
      ids.forEach(id => socket.emit('auction:leave', id));
    };
  }, [liveKey]);

  usePageStatus(rows === null && !failure ? 'Loading' : null);

  if (failure && !stats) {
    return (
      <div className="pb-16 pt-1">
        <PageLoadError
          area="AUC"
          title="We couldn’t load live auctions"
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

  const current = TABS.find(t => t.key === tab)!;
  const timeHead = tab === 'scheduled' ? 'Starts in' : tab === 'ended' ? 'Ended' : 'Time left';

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title="Live auctions" description="Running auctions, bids and fair-bidding checks." path="/auctions" noindex />
      <h1 className="sr-only">Live auctions</h1>

      <ErrorAlert>{error}</ErrorAlert>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {stats ? (
          <>
            <StatCard
              icon="gavel"
              label="Live now"
              value={num(stats.live_now)}
              caption={`Across ${num(stats.live_sellers)} ${stats.live_sellers === 1 ? 'seller' : 'sellers'}`}
            />
            <StatCard icon="autobid" label="Bids in the last hour" value={num(stats.bids_last_hour)} caption="Refreshes every 15 seconds" />
            <StatCard
              icon="bell"
              label="Ending within 1 hour"
              value={num(stats.ending_within_hour)}
              caption={
                stats.live_now
                  ? stats.anti_snipe_on === stats.live_now
                    ? 'Anti-snipe is on for all of them'
                    : `Anti-snipe on for ${num(stats.anti_snipe_on)} of ${num(stats.live_now)} live`
                  : 'Anti-snipe adds time to late bids'
              }
            />
            <StatCard
              icon="shield"
              label="Clock extensions today"
              value={stats.clock_extensions_today != null ? num(stats.clock_extensions_today) : '—'}
              caption="Not recorded yet: late bids add time, but we don’t count them"
            />
          </>
        ) : (
          Array.from({ length: 4 }, (_, i) => <StatCardSkeleton key={i} />)
        )}
      </div>

      <TabBar
        label="Auctions by status"
        active={tab}
        items={TABS.map(t => ({
          key: t.key,
          label: t.label,
          count: counts ? counts[t.key] : null,
          to: `/auctions?tab=${t.key}${search ? `&search=${encodeURIComponent(search)}` : ''}`,
        }))}
      />

      <SectionCard
        icon={<Gavel className="size-5 text-[#0E8B8A]" aria-hidden />}
        title="Auctions"
        description="Watch running auctions and open one to see who’s bidding."
        right={
          <div className="relative w-64 max-w-full">
            <Label htmlFor={searchId} className="sr-only">
              Search item or seller
            </Label>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
            <Input
              id={searchId}
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search item or seller"
              className="h-10 rounded-[12px] border-line bg-white pl-9 text-[14px] placeholder:text-faint"
            />
          </div>
        }
      >
        {rows === null ? (
          <TableSkeleton rows={5} />
        ) : rows.length === 0 ? (
          <EmptyRows>{search ? `Nothing found for “${search}”.` : current.empty}</EmptyRows>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line">
                  <th scope="col" className={cn(th, 'pl-6')}>Item</th>
                  <th scope="col" className={th}>{tab === 'ended' ? 'Final bid' : 'Current bid'}</th>
                  <th scope="col" className={th}>Bids</th>
                  <th scope="col" className={th}>{timeHead}</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={cn(th, 'pr-6 text-right')}>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(a => (
                  <tr
                    key={`${a.id}:${flash[a.id] || 0}`}
                    className={cn('border-b border-line last:border-0', flash[a.id] && 'gb-row-flash')}
                  >
                    <td className={cn(td, 'pl-6')}>
                      <div className="flex min-w-0 items-center gap-3">
                        <Thumb src={a.image ? mediaUrl(a.image) : null} alt="" />
                        <div className="min-w-0">
                          <Link
                            to={`/auctions/${a.id}`}
                            className="block truncate rounded text-[14px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                          >
                            {a.title}
                          </Link>
                          <div className="truncate text-[13px] text-slate">{a.seller?.name ?? '—'}</div>
                        </div>
                      </div>
                    </td>
                    <td className={cn(td, 'whitespace-nowrap text-[14px] font-medium text-ink tabular-nums')}>
                      {a.bids ? money(a.current_price) : <span className="font-normal text-slate">Starts {money(a.starting_price)}</span>}
                    </td>
                    <td className={cn(td, 'text-[14px] text-ink tabular-nums')}>{num(a.bids)}</td>
                    <td className={cn(td, 'whitespace-nowrap text-[14px] tabular-nums')}>
                      <TimeCell row={a} now={now} />
                    </td>
                    <td className={td}>
                      <PhaseChip phase={a.phase} sold={!!a.order} />
                    </td>
                    <td className={cn(td, 'pr-6 text-right')}>
                      {a.status === 'active' ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span tabIndex={0} className="inline-flex rounded-[10px] focus-visible:outline-2 focus-visible:outline-blue-brand">
                              <Button variant="outline" disabled className={cn(secondary, 'h-9 px-3.5')} aria-describedby={`${searchId}-pause`}>
                                Pause
                              </Button>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>Needs a decision</TooltipContent>
                        </Tooltip>
                      ) : (
                        <Link
                          to={`/auctions/${a.id}`}
                          className="inline-flex h-9 items-center rounded-[10px] border border-line bg-white px-3.5 text-[14px] font-medium text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
                        >
                          Open
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows?.some(a => a.status === 'active') ? (
          <p id={`${searchId}-pause`} className="border-t border-line px-6 py-3 text-[13px] text-slate">
            {NEEDS_DECISION}
          </p>
        ) : null}
        {paging.totalPages > 1 ? (
          <Pagination
            page={page}
            totalPages={paging.totalPages}
            total={paging.total}
            limit={paging.limit}
            onChange={p => patch({ page: p > 1 ? String(p) : null })}
          />
        ) : null}
      </SectionCard>

      <SectionCard
        icon={<Zap className="size-5 text-[#7C68E8]" aria-hidden />}
        title="Bid activity"
        description="Latest bids across all auctions. Open an auction to check who’s bidding on it."
      >
        {activity === null ? (
          <TableSkeleton rows={4} />
        ) : activity.length === 0 ? (
          <EmptyRows>No bids yet.</EmptyRows>
        ) : (
          <ul>
            {activity.map(b => (
              <li key={b.id} className="flex items-center gap-3 border-b border-line px-6 py-3 last:border-0">
                <Avatar name={b.bidder?.name ?? '?'} seed={b.bidder?.id ?? b.id} />
                <p className="min-w-0 flex-1 truncate text-[14px] text-slate">
                  <span className="font-medium text-ink">{b.bidder?.name ?? 'Deleted account'}</span>{' '}
                  {b.auto ? 'auto-bid' : 'bid'} on{' '}
                  {b.auction ? (
                    <Link to={`/auctions/${b.auction.id}`} className="rounded text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand">
                      {b.auction.title}
                    </Link>
                  ) : (
                    'an auction'
                  )}
                </p>
                <span className="text-[14px] font-medium text-ink tabular-nums">{money(b.amount)}</span>
                <span className="w-20 text-right text-[13px] text-slate" title={friendlyTime(b.at)}>
                  {ago(b.at, now)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

function TimeCell({ row, now }: { row: BoardRow; now: number }) {
  if (row.status === 'scheduled') return <span className="text-ink">{timeLeft(row.start_time, now)}</span>;
  if (row.status === 'ended' || row.status === 'cancelled') return <span className="text-slate">{friendlyTime(row.end_time)}</span>;
  if (row.status === 'paused') return <span className="text-slate">Paused</span>;
  return (
    <span className={endingSoon(row.end_time, now) ? 'font-medium text-[#DB7A2E]' : 'text-ink'}>{timeLeft(row.end_time, now)}</span>
  );
}
