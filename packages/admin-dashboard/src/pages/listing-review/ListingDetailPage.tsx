import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { History, Image as ImageIcon, List, ShieldCheck, Users, Wrench } from 'lucide-react';
import { toast } from 'sonner';
import { SectionCard } from '@/components/attention';
import { Seo } from '@/components/Seo';
import { Chip, Note, redOutline, secondary } from '@/components/SellerApplicationPanel';
import { PageLoadError, usePageCrumb } from '@/components/states';
import { Button } from '@/components/ui/button';
import { useAccess } from '@/lib/access';
import { ago, friendlyTime, money } from '@/lib/format';
import { listingReviewApi, type ReviewListing } from '@/lib/listingReviewApi';
import { cn } from '@/lib/utils';
import { DetailSkeleton, Fact, LinkButton, LoadingStatus, dayMonth, errorText, num, primary } from '../people/shared';
import {
  ChecksRows,
  DECISION_TEXT,
  DecisionNote,
  PhotoGrid,
  ReasonPicker,
  SellerWrote,
  gradeText,
  listingStatus,
  minutesText,
  photosOf,
  rangeText,
  reasonLabels,
  useReviewDecisions,
  waitText,
} from './parts';

/** /gadgets/:id — a new listing, a fresh page. */
export function ListingDetailPage() {
  const { id = '' } = useParams();
  return <ListingView key={id} id={id} />;
}

/**
 * One listing in full (Listing review › item): the header with its status, the decisions and the
 * numbers; photos and everything the seller wrote; the automatic checks we run; the seller's record;
 * and the reasons to send it back.
 */
function ListingView({ id }: { id: string }) {
  const navigate = useNavigate();
  const [item, setItem] = useState<ReviewListing | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const loaded = useRef(false);
  const [reasons, setReasons] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());
  const canDecide = useAccess().can('listings', 'manage');

  usePageCrumb(item?.title ?? null);

  const load = useCallback(() => {
    listingReviewApi
      .get(id)
      .then(r => {
        loaded.current = true;
        setItem(r.data);
        setFailure(null);
        setNow(Date.now());
      })
      .catch(e => {
        if (!loaded.current) setFailure(e);
        else toast.error('We couldn’t refresh this listing', { description: errorText(e) });
      });
  }, [id]);
  useEffect(load, [load]);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);

  const decisions = useReviewDecisions(kind => {
    setReasons([]);
    load();
    if (kind === 'approved') navigate('/gadgets?status=pending');
  });

  if (!item) {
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
          area="LST"
          title="We couldn’t load this listing"
          error={failure}
          onRetry={() => {
            setFailure(null);
            load();
          }}
        />
      </div>
    );
  }

  const status = listingStatus(item.status, item.rejection_final);
  const waiting = item.status === 'pending';
  const deciding = waiting && canDecide;
  const toLook = item.checks.filter(c => c.tone === 'problem' || c.tone === 'look').length;
  const h = item.seller_history;
  const s = item.auction_settings;

  return (
    <div className="flex flex-col gap-6 pb-16">
      <Seo title={`${item.title} · Listing review`} description="Review a listing before it goes live." path={`/gadgets/${item.id}`} noindex />

      <section className="gb-elev rounded-[24px] border border-white/80 bg-white/90 px-6 py-6">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={status.tone}>{status.text}</Chip>
          {toLook ? (
            <Chip tone={item.checks.some(c => c.tone === 'problem') ? 'danger' : 'warn'}>
              {toLook} {toLook === 1 ? 'check' : 'checks'} to look at
            </Chip>
          ) : item.checks.length ? (
            <Chip tone="ok">No problems found</Chip>
          ) : null}
          {deciding ? (
            <div className="ml-auto flex flex-wrap gap-2">
              <Button variant="outline" className={redOutline} disabled={decisions.busy} onClick={() => decisions.turnDown(item)}>
                Reject
              </Button>
              <Button
                variant="outline"
                className={secondary}
                disabled={decisions.busy}
                onClick={() => decisions.requestChanges(item, reasons)}
              >
                Ask for changes{reasons.length ? ` (${reasons.length})` : ''}
              </Button>
              <Button className={primary} disabled={decisions.busy} onClick={() => decisions.approve(item, [])}>
                {decisions.busy ? 'Saving…' : 'Approve'}
              </Button>
            </div>
          ) : item.auction ? (
            <div className="ml-auto">
              <LinkButton to={`/auctions/${item.auction.id}`} className="h-10 px-4">
                Open the auction
              </LinkButton>
            </div>
          ) : null}
        </div>
        <div className="mt-5 flex min-w-0 items-center gap-5">
          <span aria-hidden className="grid size-20 shrink-0 place-items-center rounded-[18px] bg-blue-tint text-blue-brand">
            <ImageIcon className="size-8" strokeWidth={1.6} />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-[30px] font-medium leading-tight tracking-[-0.02em] text-ink">{item.title}</h1>
            <p className="mt-1 text-[16px] text-slate">
              {[item.profile_label, h?.name ?? item.seller?.full_name, item.queued_at ? `sent ${ago(item.queued_at, now).toLowerCase()}` : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </div>
        <dl className="mt-6 grid grid-cols-2 gap-x-5 gap-y-5 border-t border-line pt-5 sm:grid-cols-3 lg:grid-cols-5">
          <Fact k="Start price">{s.starting_price != null ? money(s.starting_price) : '—'}</Fact>
          <Fact k="Similar sold for">
            <span className={cn(!item.price_range && 'text-[16px] font-normal text-slate')}>{rangeText(item.price_range)}</span>
          </Fact>
          <Fact k="Category">{item.category_name ?? '—'}</Fact>
          <Fact k="Grade">{gradeText(item.condition)}</Fact>
          <Fact k={waiting ? 'Waiting' : 'Sent'}>
            {waiting ? <Chip tone="info">{waitText(item.queued_at, now)}</Chip> : dayMonth(item.queued_at)}
          </Fact>
        </dl>
      </section>

      {item.duplicate ? (
        <Note tone="danger" title="This IMEI or serial is on another seller’s listing or a recent sale">
          <ul className="mt-1 flex flex-col gap-1">
            {item.identifier_matches.map(m => (
              <li key={m.gadget_id}>
                <Link to={`/gadgets/${m.gadget_id}`} className="font-medium text-ink underline-offset-2 hover:underline">
                  {m.title}
                </Link>{' '}
                <span className="text-slate">
                  · {m.same_seller ? 'same seller' : m.seller_name ?? 'another seller'} ·{' '}
                  {m.sold_at ? `sold ${dayMonth(m.sold_at)}` : `listed ${dayMonth(m.created_at)}`}
                </span>
              </li>
            ))}
          </ul>
        </Note>
      ) : null}
      <DecisionNote item={item} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<ImageIcon className="size-5 text-blue-brand" aria-hidden />}
            title="Photos"
            description={`${num(photosOf(item).filter(p => p.src).length)} photos from the seller. Open one to see it full size.`}
          >
            <div className="p-6">
              <PhotoGrid item={item} columns="grid-cols-2 sm:grid-cols-3" />
            </div>
          </SectionCard>
          <SectionCard
            icon={<List className="size-5 text-blue-brand" aria-hidden />}
            title="What the seller wrote"
            description="What buyers will read, plus the hidden lowest price and the full IMEI or serial (our team only)."
          >
            <SellerWrote item={item} />
          </SectionCard>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard
            icon={<ShieldCheck className="size-5 text-[#DB7A2E]" aria-hidden />}
            title="Automatic checks"
            description="Run when you open the listing. We don’t match photos against stock images yet."
          >
            <ChecksRows checks={item.checks} />
          </SectionCard>

          <SectionCard icon={<Users className="size-5 text-[#7C68E8]" aria-hidden />} title="Seller" description={sellerLine(item)}>
            {h ? (
              <>
                <div className="border-b border-line px-6 py-4">
                  <LinkButton to={`/sellers/${h.id}`} className="h-10 px-4">
                    Open seller
                  </LinkButton>
                </div>
                <dl>
                  <Stat k="Sales">{num(h.sales)}</Stat>
                  <Stat k="Passed inspection">
                    {h.passed_percent != null ? `${h.passed_percent}%` : <span className="text-slate">No inspections yet</span>}
                  </Stat>
                  <Stat k="Changes asked before">
                    {h.changes_asked.of ? (
                      `${num(h.changes_asked.count)} of ${h.changes_asked.of >= 50 ? 'last 50' : num(h.changes_asked.of)}`
                    ) : (
                      <span className="text-slate">No earlier reviews</span>
                    )}
                  </Stat>
                </dl>
              </>
            ) : (
              <p className="px-6 py-5 text-[14px] text-slate">The seller’s account isn’t there any more.</p>
            )}
          </SectionCard>

          {deciding ? (
            <SectionCard
              icon={<Wrench className="size-5 text-blue-brand" aria-hidden />}
              title="Ask for changes"
              description="Pick what needs fixing. The seller sees exactly these."
            >
              <div className="flex flex-col gap-3 p-6">
                <ReasonPicker
                  selected={reasons}
                  onToggle={k => setReasons(r => (r.includes(k) ? r.filter(x => x !== k) : [...r, k]))}
                  disabled={decisions.busy}
                  className="flex-col items-start"
                />
                <p className="text-[13px] text-slate">
                  {reasons.length
                    ? `Selected: ${reasonLabels(reasons).join(', ')}. Use Ask for changes above to send.`
                    : 'Nothing picked. You can also write your own note when you send it back.'}
                </p>
              </div>
            </SectionCard>
          ) : null}

          {item.reviews.length ? (
            <SectionCard icon={<History className="size-5 text-blue-brand" aria-hidden />} title="Review history">
              <ul>
                {item.reviews.map((r, i) => (
                  <li key={i} className="border-b border-line px-6 py-3.5 last:border-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-medium text-ink">{DECISION_TEXT[r.decision]}</span>
                      <span className="text-[13px] text-slate">
                        {[r.by, r.decided_at ? friendlyTime(r.decided_at) : null].filter(Boolean).join(' · ')}
                      </span>
                      {r.waited_minutes != null ? (
                        <span className="ml-auto text-[13px] text-slate">waited {minutesText(r.waited_minutes)}</span>
                      ) : null}
                    </div>
                    {r.reasons.length ? <p className="mt-1 text-[14px] text-ink">{reasonLabels(r.reasons).join(', ')}</p> : null}
                    {r.note ? <p className="mt-1 text-[14px] text-slate">“{r.note}”</p> : null}
                  </li>
                ))}
              </ul>
            </SectionCard>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Stat({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 border-b border-line px-6 py-3.5 last:border-0">
      <dt className="min-w-0 flex-1 text-[14px] text-slate">{k}</dt>
      <dd className="text-[14px] font-medium text-ink tabular-nums">{children}</dd>
    </div>
  );
}

const sellerLine = (item: ReviewListing) => {
  const h = item.seller_history;
  if (!h) return item.seller?.seller_code ?? '';
  const kyb = h.kyb_status === 'approved' ? (h.kyb_approved_at ? `verified ${dayMonth(h.kyb_approved_at)}` : 'verified') : 'KYB not approved';
  return [h.name, h.seller_code, kyb].join(' · ');
};
