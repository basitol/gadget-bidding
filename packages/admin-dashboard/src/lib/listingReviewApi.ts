import type { Disclosure } from '@gadget-bidding/shared';
import { request, type PageResult, type ReviewQueueSummary, type ReviewTiming } from '@/api';

/** ok: passed · look: a person should check · problem: failed · not_run: we couldn't check. */
export type CheckTone = 'ok' | 'look' | 'problem' | 'not_run';

export type QueueTab = 'pending' | 'listed' | 'changes' | 'rejected' | 'all';

export type ReviewDecision = 'approved' | 'changes_requested' | 'rejected';

export type QueueRow = {
  id: string;
  title: string;
  image: string | null;
  profile_label: string | null;
  status: string;
  rejection_final: boolean;
  change_reasons: string[];
  rejection_reason: string | null;
  starting_price: number | null;
  queued_at: string | null;
  /** Waiting listings: due 24 hours after they were sent (older servers: missing). */
  review?: ReviewTiming | null;
  seller: { id: string; name: string; seller_code: string } | null;
  last_decision: { decision: ReviewDecision; decided_at: string | null; by: string | null } | null;
  auction: { id: string; status: string | null } | null;
  duplicate: boolean;
  top_check: { tone: CheckTone; text: string };
};

export type QueueSummary = {
  counts: Record<Exclude<QueueTab, 'all'>, number>;
  oldest_waiting_at: string | null;
  /** Waiting listings against the 24-hour review target (older servers: missing). */
  target?: ReviewQueueSummary;
  approved_today: number;
  avg_review_minutes: number | null;
  timed_reviews: number;
};

export type ListingCheck = { key: string; label: string; tone: CheckTone; result: string; note: string };
export type CompareRow = { key: string; label: string; seller: string; ours: string; tone: CheckTone };

/** A listing as our team reviews it (GET /admin/listing-review/:id). Only staff ever see device_identifier. */
export type ReviewListing = {
  id: string;
  title: string;
  description: string;
  brand: string | null;
  model: string | null;
  condition: string;
  images: string[];
  status: string | null;
  rejection_reason: string | null;
  rejection_final: boolean;
  change_reasons: string[];
  created_at: string | null;
  updated_at: string | null;
  queued_at: string | null;
  category_name: string | null;
  specifications: Record<string, any>;
  is_listing_flow: boolean;
  profile: string | null;
  profile_label: string | null;
  identifier_kind: 'imei' | 'serial' | 'none' | null;
  device_identifier: string | null;
  duplicate: boolean;
  identifier_matches: {
    gadget_id: string;
    title: string;
    status: string;
    created_at: string;
    seller_name: string | null;
    same_seller: boolean;
    sold_at: string | null;
    counts_as_duplicate: boolean;
  }[];
  disclosures: Disclosure[];
  seller_note: string | null;
  seller_attested_at: string | null;
  auction_settings: {
    starting_price: number | null;
    reserve_price: number | null;
    buy_now_price: number | null;
    bid_increment: number | null;
    duration_hours: number | null;
    start_now: boolean;
  };
  price_range: { low: number; high: number; count: number } | null;
  checks: ListingCheck[];
  top_check: { tone: CheckTone; text: string };
  compare: CompareRow[];
  reviews: {
    decision: ReviewDecision;
    reasons: string[];
    note: string | null;
    by: string | null;
    decided_at: string | null;
    waited_minutes: number | null;
  }[];
  seller: { id: string; full_name: string; phone_number: string; email: string | null; seller_code: string } | null;
  seller_history: {
    id: string;
    name: string;
    owner_name: string;
    email: string | null;
    phone_number: string;
    seller_code: string;
    kyb_status: string;
    kyb_approved_at: string | null;
    other_listings: number;
    sales: number;
    inspected: number;
    passed_percent: number | null;
    changes_asked: { count: number; of: number };
  } | null;
  auction: { id: string; status: string | null; current_price: number } | null;
};

const qs = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => v !== undefined && v !== '' && s.set(k, String(v)));
  const out = s.toString();
  return out ? `?${out}` : '';
};

export const listingReviewApi = {
  queue: (params: { status: QueueTab; search?: string; page?: number }) =>
    request<PageResult<QueueRow> & { summary: QueueSummary }>(`/admin/listing-review${qs(params)}`),
  get: (id: string) => request<{ data: ReviewListing }>(`/admin/listing-review/${id}`),
  approve: (id: string, checklist: string[]) =>
    request(`/admin/listing-review/${id}/approve`, { method: 'POST', body: JSON.stringify({ checklist }) }),
  requestChanges: (id: string, reasons: string[], note: string) =>
    request(`/admin/listing-review/${id}/request-changes`, { method: 'POST', body: JSON.stringify({ reasons, note }) }),
  turnDown: (id: string, reason: string) =>
    request(`/admin/listing-review/${id}/turn-down`, { method: 'POST', body: JSON.stringify({ reason }) }),
};
