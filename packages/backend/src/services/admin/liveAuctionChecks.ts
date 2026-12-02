/**
 * Admin Live auctions: where an auction stands and the "Fair bidding checks" on one auction. Pure;
 * liveAuctions.service loads the data. Only checks we can run on real data are listed: anti-snipe
 * extensions aren't recorded anywhere yet, so that row says so instead of showing a number.
 */
import type { CheckTone } from './listingChecks';

/** An auction ending within this is "Ending soon". */
export const ENDING_SOON_MS = 60 * 60_000;
/** An account younger than this is a "new account". */
export const NEW_ACCOUNT_DAYS = 7;
/** Bid on at least this many of the seller's other auctions (last 90 days) to count as a repeat bidder. */
export const REPEAT_AUCTIONS = 3;

export type AuctionPhase = 'live' | 'ending_soon' | 'paused' | 'scheduled' | 'ended' | 'cancelled';

export const auctionPhase = (status: string | null | undefined, endTime: Date, now = Date.now()): AuctionPhase => {
  if (status === 'active') return endTime.getTime() - now <= ENDING_SOON_MS ? 'ending_soon' : 'live';
  if (status === 'paused' || status === 'scheduled' || status === 'cancelled') return status;
  return 'ended';
};

/** null: no reserve. Met once the highest bid reaches it. */
export const reserveState = (reserve: number | null, highest: number, bids: number): 'met' | 'not_met' | null => {
  if (reserve == null || reserve <= 0) return null;
  return bids > 0 && highest >= reserve ? 'met' : 'not_met';
};

export type FairCheck = {
  key: 'same_device' | 'same_card' | 'linked_bidders' | 'new_accounts' | 'repeat_bidders' | 'clock_extensions';
  label: string;
  tone: CheckTone;
  result: string;
  /** The bidders behind a flag (admins only). */
  people: { id: string; name: string }[];
};

export type FairInput = {
  bidders: {
    id: string;
    name: string;
    created_at: Date | null;
    /** Used the app on a phone the seller (or their store staff) also uses, or saved for 2-step. */
    shares_seller_device: boolean;
    /** Has a saved card the seller also saved (same card signature). Optional for older callers. */
    shares_seller_card?: boolean;
    /** Other bidders on this auction sharing a phone, card or phone number with this one. */
    linked_bidders?: number;
    /** How many of this seller's other auctions they bid on in the last 90 days. */
    other_seller_auctions: number;
  }[];
  /** The seller has a phone on record to compare with. */
  seller_has_device: boolean;
  /** The seller has a saved card to compare with. */
  seller_has_card?: boolean;
  now?: number;
};

const names = (people: { name: string }[]) =>
  people.length <= 2 ? people.map(p => p.name).join(', ') : `${people[0].name}, ${people[1].name} and ${people.length - 2} more`;

export const fairBiddingChecks = (input: FairInput): FairCheck[] => {
  const now = input.now ?? Date.now();
  const pick = (list: FairInput['bidders']) => list.map(b => ({ id: b.id, name: b.name }));

  const shared = pick(input.bidders.filter(b => b.shares_seller_device));
  const fresh = pick(
    input.bidders.filter(b => b.created_at && now - b.created_at.getTime() < NEW_ACCOUNT_DAYS * 86_400_000)
  );
  const repeat = pick(input.bidders.filter(b => b.other_seller_auctions >= REPEAT_AUCTIONS));
  const sameCard = pick(input.bidders.filter(b => b.shares_seller_card));
  const linked = pick(input.bidders.filter(b => (b.linked_bidders ?? 0) > 0));

  return [
    !input.seller_has_device
      ? { key: 'same_device', label: 'Bidder on the seller’s device', tone: 'not_run', result: 'Seller has no saved device', people: [] }
      : shared.length
        ? { key: 'same_device', label: 'Bidder on the seller’s device', tone: 'problem', result: `${shared.length} · ${names(shared)}`, people: shared }
        : { key: 'same_device', label: 'Bidder on the seller’s device', tone: 'ok', result: 'None found', people: [] },
    !input.seller_has_card
      ? { key: 'same_card', label: 'Bidder using the seller’s card', tone: 'not_run', result: 'Seller has no saved card', people: [] }
      : sameCard.length
        ? { key: 'same_card', label: 'Bidder using the seller’s card', tone: 'problem', result: `${sameCard.length} · ${names(sameCard)}`, people: sameCard }
        : { key: 'same_card', label: 'Bidder using the seller’s card', tone: 'ok', result: 'None found', people: [] },
    linked.length
      ? {
          key: 'linked_bidders',
          label: 'Bidders sharing a phone, card or number',
          tone: 'look',
          result: `${linked.length} · ${names(linked)}`,
          people: linked,
        }
      : { key: 'linked_bidders', label: 'Bidders sharing a phone, card or number', tone: 'ok', result: 'None found', people: [] },
    fresh.length
      ? { key: 'new_accounts', label: 'New accounts bidding', tone: 'look', result: `${fresh.length} · ${names(fresh)}`, people: fresh }
      : { key: 'new_accounts', label: 'New accounts bidding', tone: 'ok', result: 'None', people: [] },
    repeat.length
      ? {
          key: 'repeat_bidders',
          label: 'Same bidders on this seller’s items',
          tone: 'look',
          result: `${repeat.length} · ${names(repeat)}`,
          people: repeat,
        }
      : { key: 'repeat_bidders', label: 'Same bidders on this seller’s items', tone: 'ok', result: 'Normal', people: [] },
    { key: 'clock_extensions', label: 'Clock extensions', tone: 'not_run', result: 'Not recorded yet', people: [] },
  ];
};
