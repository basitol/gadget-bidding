import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Gavel, Image as ImageIcon, ShieldCheck, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { SectionCard } from '@/components/attention';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Seo } from '@/components/Seo';
import { Chip, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { usePagedRows } from '@/components/TablePager';
import { Button } from '@/components/ui/button';
import { refreshQueues } from '@/hooks/useQueues';
import { useAccess } from '@/lib/access';
import { ago, friendlyTime, money } from '@/lib/format';
import { liveAuctionsApi, type AuctionBid, type AuctionDetail } from '@/lib/liveAuctionsApi';
import { connectAdminSocket } from '@/lib/socket';
import { cn } from '@/lib/utils';
import { CHECK_TONE } from '../listing-review/parts';
import {
  Avatar,
  DetailSkeleton,
  Fact,
  LinkButton,
  LoadingStatus,
  PagedRowsState,
  dayMonth,
  errorText,
  num,
  td,
  th,
} from '../people/shared';
import { NEEDS_DECISION, PhaseChip, endingSoon, timeLeft, useNow } from './parts';

/** /auctions/:id — a new auction, a fresh page. */
export function AuctionDetailPage() {
  const { id = '' } = useParams();
  return <AuctionView key={id} id={id} />;
}

const TZ = 'Africa/Lagos';
const startedAt = (iso: string) =>
  `${dayMonth(iso)}, ${new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ }).toLowerCase()}`;

/**
 * One auction (Live auctions › item): its numbers, the bid history with who bid (admins only), the
 * listing, and the fair-bidding checks. Updates as bids land. Cancel is the existing one (before the
 * first bid); Add 1 hour, End now and Pause need a decision.
 */
function AuctionView({ id }: { id: string }) {
  const { confirm } = useConfirmDialog();
  const [a, setA] = useState<AuctionDetail | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const loaded = useRef(false);
  const [version, setVersion] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const now = useNow(1000);
  const canManage = useAccess().can('auctions', 'manage');

  usePageCrumb(a?.title ?? null);

  const load = useCallback(() => {
    liveAuctionsApi
      .get(id)
      .then(r => {
        loaded.current = true;
        setA(r.data);
        setFailure(null);
      })
      .catch(e => {
        if (!loaded.current) setFailure(e);
        else toast.error('We couldn’t refresh this auction', { description: errorText(e) });
      });
  }, [id]);
  useEffect(load, [load]);

  const bids = usePagedRows<AuctionBid>(page => liveAuctionsApi.bids(id, page), id, String(version));

  // New bids: refresh the numbers and the history.
  const running = a?.status === 'active';
  useEffect(() => {
    if (!running) return;
    const socket = connectAdminSocket();
    if (!socket) return;
    const join = () => socket.emit('auction:join', id);
    if (socket.connected) join();
    socket.on('connect', join);
    const onBid = (data: { bid?: { auction_id?: string } }) => {
      if (data.bid?.auction_id !== id) return;
      load();
      setVersion(v => v + 1);
    };
    socket.on('bid:placed', onBid);
    return () => {
      socket.off('connect', join);
      socket.off('bid:placed', onBid);
      socket.emit('auction:leave', id);
    };
  }, [id, running, load]);

  if (!a) {
    if (!failure) {
      return (
        <>
          <LoadingStatus />
          <DetailSkeleton />
        </>
      );
    }
    return (
      <div className="pb-16 pt-1">
        <PageLoadError
          area="AUC"
          title="We couldn’t load this auction"
          error={failure}
          onRetry={() => {
            setFailure(null);
            load();
          }}
        />
      </div>
    );
  }

  const open = a.status === 'active' || a.status === 'scheduled';

  const cancel = async () => {
    if (
      !(await confirm({
        title: `Cancel ${a.title}?`,
        description:
          'It comes off the marketplace now, and the seller can’t relist an auction our team cancelled. It has no bids, so no one’s money is held.',
        confirmLabel: 'Cancel auction',
        cancelLabel: 'Keep it',
        danger: true,
      }))
    )
      return;
    setCancelling(true);
    try {
      await liveAuctionsApi.cancel(a.id);
      toast.success('Auction cancelled', { description: 'It’s off the marketplace.' });
      refreshQueues();
      load();
    } catch (e) {
      toast.error('That didn’t cancel', { description: errorText(e) });
    } finally {
      setCancelling(false);
    }
  };

  const disabledAction = (text: string) => (
    <Button key={text} variant="outline" disabled className={secondary} title={NEEDS_DECISION} aria-describedby="auction-needs-decision">
      {text}
    </Button>
  );

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title={`${a.title} · Live auctions`} description="One auction: bids, listing and fair-bidding checks." path={`/auctions/${a.id}`} noindex />

      <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90 px-6 py-6">
        <div className="flex flex-wrap items-center gap-2">
          <PhaseChip phase={a.phase} sold={!!a.order} />
          {open ? <Chip tone="neutral">{a.anti_snipe.on ? `Anti-snipe on · ${a.anti_snipe.minutes} min` : 'Anti-snipe off'}</Chip> : null}
          {a.reserve ? <Chip tone={a.reserve === 'met' ? 'ok' : 'warn'}>{a.reserve === 'met' ? 'Reserve met' : 'Reserve not met'}</Chip> : null}
          {open ? (
            <div className="ml-auto flex flex-wrap gap-2">
              {a.status === 'active' ? [disabledAction('Add 1 hour'), disabledAction('End now'), disabledAction('Pause')] : null}
              <Button
                variant="outline"
                className={redOutline}
                disabled={!a.can_cancel || !canManage || cancelling}
                title={
                  !canManage
                    ? 'Your role can see auctions but not change them.'
                    : a.can_cancel
                      ? undefined
                      : 'Needs a decision: cancelling after the first bid doesn’t release bidders’ ₦1,000 holds yet.'
                }
                onClick={cancel}
              >
                {cancelling ? 'Cancelling…' : 'Cancel'}
              </Button>
            </div>
          ) : null}
        </div>
        {open ? (
          <p id="auction-needs-decision" className="mt-2 text-right text-[13px] text-slate">
            {a.status === 'active' ? 'Add 1 hour, End now and Pause need a decision before they can be built. ' : ''}
            {a.can_cancel ? 'Cancel works until the first bid.' : 'Cancel needs a decision once there are bids (holds aren’t released yet).'}
          </p>
        ) : null}

        <div className="mt-5 flex min-w-0 items-center gap-5">
          <span aria-hidden className="grid size-20 shrink-0 place-items-center rounded-[18px] bg-[#E6F7F7] text-[#0E8B8A]">
            <Gavel className="size-8" strokeWidth={1.6} />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-[30px] font-medium leading-tight tracking-[-0.02em] text-ink">{a.title}</h1>
            <p className="mt-1 text-[16px] text-slate">
              {[a.seller?.name, a.status === 'scheduled' ? `starts ${startedAt(a.started_at)}` : `started ${startedAt(a.started_at)}`]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </div>

        <dl className="mt-6 grid grid-cols-2 gap-x-5 gap-y-5 border-t border-line pt-5 sm:grid-cols-3 lg:grid-cols-5">
          <Fact k="Highest bid">{a.stats.highest_bid != null ? money(a.stats.highest_bid) : <span className="text-slate">No bids</span>}</Fact>
          <Fact k="Bids">{num(a.stats.bids)}</Fact>
          <Fact k="Bidders">{num(a.stats.bidders)}</Fact>
          <Fact k="Watching">{num(a.stats.watching)}</Fact>
          <Fact k={a.status === 'active' ? 'Ends in' : a.status === 'scheduled' ? 'Starts in' : 'Ended'}>
            {a.status === 'active' ? (
              <span className={cn(endingSoon(a.end_time, now) && 'text-[#DB7A2E]')}>{timeLeft(a.end_time, now)}</span>
            ) : a.status === 'scheduled' ? (
              timeLeft(a.started_at, now)
            ) : a.status === 'paused' ? (
              <span className="text-slate">Paused</span>
            ) : (
              dayMonth(a.end_time)
            )}
          </Fact>
        </dl>
      </section>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <SectionCard
          icon={<Zap className="size-5 text-[#7C68E8]" aria-hidden />}
          title="Bid history"
          description="Newest first. Admins see who bid; buyers and the seller never do."
        >
          <PagedRowsState state={bids} what="the bids" empty="No bids yet.">
            {rows => (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[520px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line">
                      <th scope="col" className={cn(th, 'pl-6')}>Bidder</th>
                      <th scope="col" className={cn(th, 'text-right')}>Bid</th>
                      <th scope="col" className={th}>How</th>
                      <th scope="col" className={cn(th, 'pr-6')}>When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(b => (
                      <tr key={b.id} className="border-b border-line last:border-0">
                        <td className={cn(td, 'pl-6')}>
                          <div className="flex min-w-0 items-center gap-3">
                            <Avatar name={b.bidder?.name ?? '?'} seed={b.bidder?.id ?? b.id} />
                            <div className="min-w-0">
                              {b.bidder ? (
                                <Link
                                  to={`/buyers/${b.bidder.id}`}
                                  className="block truncate rounded text-[14px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
                                >
                                  {b.bidder.name}
                                </Link>
                              ) : (
                                <div className="text-[14px] text-slate">Deleted account</div>
                              )}
                              <div className="truncate text-[13px] text-slate">
                                {b.bidder?.username ? `@${b.bidder.username}` : b.bidder?.email ?? ''}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className={cn(td, 'whitespace-nowrap text-right text-[14px] font-medium text-ink tabular-nums')}>{money(b.amount)}</td>
                        <td className={cn(td, 'text-[14px] text-ink')}>{b.auto ? 'Auto-bid' : 'Manual'}</td>
                        <td className={cn(td, 'pr-6 text-[14px] text-slate')} title={friendlyTime(b.at)}>
                          {ago(b.at, now)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </PagedRowsState>
        </SectionCard>

        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<ImageIcon className="size-5 text-blue-brand" aria-hidden />}
            title="Listing"
            description={
              a.approved_by?.at
                ? `Approved${a.approved_by.name ? ` by ${a.approved_by.name}` : ''} on ${dayMonth(a.approved_by.at)}.`
                : 'No review decision on record.'
            }
          >
            {a.gadget_id ? (
              <div className="border-b border-line px-6 py-4">
                <LinkButton to={`/gadgets/${a.gadget_id}`} className="h-10 px-4">
                  Open listing
                </LinkButton>
              </div>
            ) : null}
            <dl>
              <Line k="Seller">
                {a.seller ? (
                  <Link to={`/sellers/${a.seller.id}`} className="rounded hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand">
                    {a.seller.name} · {a.seller.seller_code}
                  </Link>
                ) : (
                  '—'
                )}
              </Line>
              <Line k="Started at">{money(a.starting_price)}</Line>
              <Line k="Reserve">
                {a.reserve_price != null ? (
                  <Chip tone={a.reserve === 'met' ? 'ok' : 'warn'}>
                    {money(a.reserve_price)} · {a.reserve === 'met' ? 'met' : 'not met'}
                  </Chip>
                ) : (
                  'None'
                )}
              </Line>
              <Line k="Bid step">{a.bid_step != null ? money(a.bid_step) : '—'}</Line>
              {a.buy_now_price != null ? <Line k="Buy now">{money(a.buy_now_price)}</Line> : null}
              <Line k="Condition">{a.condition ?? '—'}</Line>
              {a.identifier_check ? (
                <Line k="IMEI / serial">
                  <Chip tone={CHECK_TONE[a.identifier_check.tone]}>{a.identifier_check.result}</Chip>
                </Line>
              ) : null}
              {a.order ? <Line k="Order">{a.order.order_number}</Line> : null}
              {a.winner ? <Line k="Winner">{a.winner.name}</Line> : null}
            </dl>
          </SectionCard>

          <SectionCard
            icon={<ShieldCheck className="size-5 text-[#DB7A2E]" aria-hidden />}
            title="Fair bidding checks"
            description="We look for sellers bidding up their own items. Devices are the phones people use the app on or saved for 2-step sign-in. Bids from the seller’s own phone or card are refused."
          >
            <dl>
              {a.fair_checks.map(c => (
                <Line key={c.key} k={c.label}>
                  <Chip tone={CHECK_TONE[c.tone]}>{c.result}</Chip>
                </Line>
              ))}
            </dl>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function Line({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 border-b border-line px-6 py-3.5 last:border-0">
      <dt className="min-w-0 flex-1 text-[14px] text-slate">{k}</dt>
      <dd className="text-right text-[14px] font-medium text-ink tabular-nums">{children}</dd>
    </div>
  );
}
