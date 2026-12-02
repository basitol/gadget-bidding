import { useEffect, useState } from 'react';
import { Gavel, X } from 'lucide-react';
import { toast } from 'sonner';
import { redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { refreshQueues } from '@/hooks/useQueues';
import { liveAuctionsApi, type AuctionDetail, type CancelReason } from '@/lib/liveAuctionsApi';
import {
  AuditNote,
  Choices,
  SheetBody,
  SheetFoot,
  WhatHappens,
  checkNote,
  sheetClass,
  type Option,
} from '../people/sheets';
import { errorText } from '../people/shared';

const REASONS: Option<CancelReason>[] = [
  { key: 'fake_listing', title: 'Fake or stolen item', sub: 'Not genuine, or not theirs to sell' },
  { key: 'wrong_listing', title: 'Listing is wrong', sub: 'Wrong model, condition or a hidden fault' },
  { key: 'seller_cant_sell', title: 'Seller can’t sell it any more', sub: 'Sold in their shop, damaged, lost' },
  { key: 'other', title: 'Something else' },
];

/** Seller's fault by default for these; the admin can untick it. */
const FAULT_BY_DEFAULT: CancelReason[] = ['fake_listing', 'wrong_listing'];

/**
 * Cancel an auction (owner's rule, 2026-12-02): a reason for the audit log, an optional seller
 * strike (listings paused 7 days), and with bids a second admin approves before anything changes.
 */
export function CancelAuctionSheet({
  auction,
  open,
  onClose,
  onDone,
}: {
  auction: AuctionDetail;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState<CancelReason | null>(null);
  const [reasonError, setReasonError] = useState('');
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const [fault, setFault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    if (!open) return;
    setReason(null);
    setReasonError('');
    setNote('');
    setNoteError('');
    setFault(false);
    setFailed('');
  }, [open]);

  const bids = auction.stats.bids;
  const bidders = auction.stats.bidders;
  const approval = auction.cancel_needs_approval;

  const happens = [
    approval
      ? 'Nothing changes until another admin approves it. They’ll see it on this page.'
      : 'It comes off the marketplace now.',
    bidders
      ? `${bidders} bidder${bidders === 1 ? '' : 's'} get${bidders === 1 ? 's' : ''} their ₦1,000 commitment back and a message that our team cancelled it.`
      : 'Nobody has bid, so no one’s money is held.',
    fault
      ? 'The seller’s listings are paused for 7 days (their other live auctions pause and keep their time).'
      : 'The seller is told it was cancelled and why.',
    'The reason and your note go in the audit log.',
  ];

  const submit = async () => {
    const rErr = reason ? '' : 'Pick why you’re cancelling it.';
    const nErr = checkNote(reason === 'other', note);
    setReasonError(rErr);
    setNoteError(nErr);
    if (!reason || rErr || nErr) return;
    setBusy(true);
    setFailed('');
    try {
      const r = await liveAuctionsApi.cancel(auction.id, { reason, note: note.trim() || undefined, seller_fault: fault });
      if (r.data?.status === 'pending') {
        toast.success('Sent for approval', { description: 'Another admin has to approve it before anything changes.' });
      } else {
        toast.success('Auction cancelled', {
          description: bidders ? 'Bidders got their ₦1,000 back.' : 'It’s off the marketplace.',
        });
      }
      refreshQueues();
      onClose();
      onDone();
    } catch (e) {
      setFailed(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={o => !o && !busy && onClose()}>
      <SheetContent showCloseButton={false} className={sheetClass}>
        <SheetHeader className="flex-row items-center gap-3 border-b border-line px-6 py-5">
          <span aria-hidden className="grid size-12 shrink-0 place-items-center rounded-[12px] bg-[#FDF0F2] text-[#D9536A]">
            <Gavel className="size-5" strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1">
            <SheetTitle className="truncate text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">
              Cancel {auction.title}?
            </SheetTitle>
            <SheetDescription className="truncate text-[14px] text-slate">
              {bids ? `${bids} bid${bids === 1 ? '' : 's'} from ${bidders} bidder${bidders === 1 ? '' : 's'}` : 'No bids yet'}
              {auction.seller ? ` · ${auction.seller.name}` : ''}
            </SheetDescription>
          </div>
          <SheetClose asChild>
            <Button
              variant="outline"
              aria-label="Close"
              className="size-9 shrink-0 rounded-[10px] border-line bg-white p-0 text-ink hover:bg-fill focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              <X className="size-4" aria-hidden />
            </Button>
          </SheetClose>
        </SheetHeader>
        <SheetBody>
          <Choices
            legend="Why?"
            options={REASONS}
            value={reason}
            error={reasonError}
            onChange={k => {
              setReason(k);
              setReasonError('');
              setFault(FAULT_BY_DEFAULT.includes(k));
              if (noteError && !checkNote(k === 'other', note)) setNoteError('');
            }}
          />
          <label className="flex min-h-11 cursor-pointer items-start gap-3 text-[14px] text-ink">
            <Checkbox
              checked={fault}
              onCheckedChange={v => setFault(v === true)}
              className="mt-0.5 size-5 rounded-[6px] border-line data-checked:border-blue-brand data-checked:bg-blue-brand"
            />
            <span>
              <span className="font-medium">It’s the seller’s fault</span>
              <span className="mt-0.5 block text-[13px] text-slate">Pause their listings for 7 days.</span>
            </span>
          </label>
          <AuditNote
            value={note}
            onChange={setNote}
            required={reason === 'other'}
            placeholder="e.g. IMEI shows as blacklisted; seller confirmed it’s not theirs"
            error={noteError}
            setError={setNoteError}
          />
          <WhatHappens tone="danger" items={happens} />
        </SheetBody>
        <SheetFoot
          error={failed}
          note={approval ? 'It has bids, so a second admin approves it.' : undefined}
        >
          <Button variant="outline" className={secondary} disabled={busy} onClick={onClose}>
            Keep it
          </Button>
          <Button variant="outline" className={redOutline} disabled={busy} onClick={submit}>
            {busy ? (approval ? 'Sending…' : 'Cancelling…') : approval ? 'Ask for approval' : 'Cancel auction'}
          </Button>
        </SheetFoot>
      </SheetContent>
    </Sheet>
  );
}
