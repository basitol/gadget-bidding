import { request, type PageResult } from '@/api';
import type { CheckTone } from '@/lib/listingReviewApi';

export type BoardTab = 'live' | 'ending' | 'scheduled' | 'ended';
export type AuctionPhase = 'live' | 'ending_soon' | 'paused' | 'scheduled' | 'ended' | 'cancelled';

export type BoardRow = {
  id: string;
  status: string | null;
  phase: AuctionPhase;
  title: string;
  gadget_id: string | null;
  image: string | null;
  seller: { id: string; name: string; seller_code: string } | null;
  current_price: number;
  starting_price: number;
  bids: number;
  start_time: string;
  end_time: string;
  reserve: 'met' | 'not_met' | null;
  anti_snipe: boolean;
  winner: { id: string; name: string } | null;
  order: { id: string; order_number: string } | null;
};

export type BoardStats = {
  live_now: number;
  live_sellers: number;
  bids_last_hour: number;
  ending_within_hour: number;
  anti_snipe_on: number;
  /** Not recorded yet (null). */
  clock_extensions_today: number | null;
};

export type BidActivity = {
  id: string;
  amount: number;
  at: string | null;
  auto: boolean;
  bidder: { id: string; name: string; username: string | null } | null;
  auction: { id: string; title: string } | null;
};

export type FairCheck = {
  key: string;
  label: string;
  tone: CheckTone;
  result: string;
  people: { id: string; name: string }[];
};

export type AuctionDetail = {
  id: string;
  status: string | null;
  phase: AuctionPhase;
  title: string;
  image: string | null;
  gadget_id: string | null;
  started_at: string;
  end_time: string;
  end_reason: string | null;
  seller: { id: string; name: string; seller_code: string } | null;
  stats: { highest_bid: number | null; bids: number; bidders: number; watching: number; views: number };
  starting_price: number;
  current_price: number;
  reserve_price: number | null;
  reserve: 'met' | 'not_met' | null;
  bid_step: number | null;
  buy_now_price: number | null;
  anti_snipe: { on: boolean; minutes: number };
  condition: string | null;
  identifier_check: { tone: CheckTone; result: string } | null;
  approved_by: { name: string | null; at: string | null } | null;
  winner: { id: string; name: string } | null;
  order: { id: string; order_number: string } | null;
  fair_checks: FairCheck[];
  /** Admin Cancel is offered (before it ends). */
  can_cancel: boolean;
  /** It has bids: a second admin approves the cancel. */
  cancel_needs_approval: boolean;
  /** The latest cancel request (a pending one is waiting for a second admin). */
  cancel_request: CancelRequest | null;
  /** Pause / Add 1 hour / End now (live auctions). */
  can_change: boolean;
  /** Our team paused it: Resume gives its time back. */
  can_resume: boolean;
};

export type CancelReason = 'fake_listing' | 'wrong_listing' | 'seller_cant_sell' | 'other';
export type ActionReason = 'checking_listing' | 'technical_problem' | 'seller_request' | 'other';
export type AuctionAction = 'cancel' | 'pause' | 'resume' | 'add_hour' | 'end_now';

export type CancelRequest = {
  id: string;
  action: AuctionAction;
  status: 'pending' | 'approved' | 'declined' | 'withdrawn';
  reason: CancelReason | ActionReason;
  reason_label: string;
  note: string | null;
  seller_fault: boolean;
  bids_at_request: number;
  requested_by: { id: string; name: string | null } | null;
  decided_by: { id: string; name: string | null } | null;
  created_at: string;
  decided_at: string | null;
  /** You asked for it: you can withdraw it, another admin approves it. */
  mine: boolean;
};

export type CancelResult = { status: 'cancelled' | 'done' | 'pending' | 'declined' | 'withdrawn'; request: CancelRequest };

export type AuctionBid = {
  id: string;
  amount: number;
  at: string | null;
  auto: boolean;
  status: string | null;
  bidder: { id: string; name: string; username: string | null; email: string | null } | null;
};

const qs = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => v !== undefined && v !== '' && s.set(k, String(v)));
  const out = s.toString();
  return out ? `?${out}` : '';
};

export const liveAuctionsApi = {
  board: (params: { tab: BoardTab; search?: string; page?: number }) =>
    request<PageResult<BoardRow> & { stats: BoardStats; counts: Record<BoardTab, number> }>(`/admin/live-auctions${qs(params)}`),
  activity: () => request<{ data: BidActivity[] }>('/admin/live-auctions/activity'),
  get: (id: string) => request<{ data: AuctionDetail }>(`/admin/live-auctions/${id}`),
  bids: (id: string, page = 1) => request<PageResult<AuctionBid>>(`/admin/live-auctions/${id}/bids?page=${page}`),
  /** Cancels now, or (with bids) asks a second admin. The reason goes in the audit log. */
  cancel: (id: string, body: { reason: CancelReason; note?: string; seller_fault: boolean }) =>
    request<{ data: CancelResult }>(`/admin/auctions/${id}/cancel`, { method: 'POST', body: JSON.stringify(body) }),
  /** Pause, Add 1 hour or End now: done now, or (with bids) asks a second admin. */
  action: (id: string, body: { action: 'pause' | 'add_hour' | 'end_now'; reason: ActionReason; note?: string }) =>
    request<{ data: CancelResult }>(`/admin/auctions/${id}/action`, { method: 'POST', body: JSON.stringify(body) }),
  resume: (id: string) => request<{ data: CancelResult }>(`/admin/auctions/${id}/resume`, { method: 'POST', body: '{}' }),
  approveCancel: (id: string) =>
    request<{ data: CancelResult }>(`/admin/auctions/${id}/cancel-request/approve`, { method: 'POST', body: '{}' }),
  /** Decline someone else's request, or withdraw your own. */
  declineCancel: (id: string) =>
    request<{ data: CancelResult }>(`/admin/auctions/${id}/cancel-request/decline`, { method: 'POST', body: '{}' }),
};
