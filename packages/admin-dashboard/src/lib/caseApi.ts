import { request, type ReviewQueueSummary, type ReviewTiming } from '@/api';

/** Disputes desk calls: the three tabs, the case page's extras, taking a case, messages to one side. */

export type CaseTab = 'open' | 'waiting' | 'resolved';
export type CaseTone = 'info' | 'ok' | 'warn' | 'danger' | 'neutral' | 'violet';

export type CaseRow = {
  id: string;
  case_number: string;
  order_id: string | null;
  order_number: string | null;
  item: { title: string; image: string | null };
  seller: string | null;
  buyer: string | null;
  reason: string;
  description: string;
  opened_at: string | null;
  tab: CaseTab;
  chip: { label: string; tone: CaseTone };
  held: number | null;
  due_at: string | null;
  /** In review: due 48 hours after it was opened (older servers: missing). */
  review?: ReviewTiming | null;
};

export type CaseQueue = {
  data: CaseRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  counts: Record<CaseTab, number>;
  /** Cases in review against the 48-hour decision target (older servers: missing). */
  review_target?: ReviewQueueSummary;
};

export type SellerFile = { url: string; kind: 'photo' | 'video' | 'pdf'; name: string; seconds?: number };

/** GET /admin/disputes/:id (case.service format for our team) — the fields the case page reads. */
export type TeamCase = {
  id: string;
  case_number: string;
  status: string | null;
  in_review: boolean;
  outcome: 'refund' | 'not_upheld' | null;
  findings: string | null;
  next_step: string | null;
  decided_at: string | null;
  second_review_requested_at: string | null;
  problem: { type: string; label: string; description: string };
  photos: string[];
  videos: string[];
  hub_findings: { label: string; value: string }[];
  created_at: string | null;
  order: {
    id: string;
    order_number: string;
    total_amount: number;
    gadget: { title: string; images: string[]; condition: string } | null;
  };
  messages: {
    id: string;
    role: 'buyer' | 'seller' | 'team';
    author: string;
    body: string;
    at: string;
    audience?: 'buyer' | 'seller' | null;
    team_member?: string | null;
  }[];
  return: {
    method: 'dropoff' | 'pickup';
    code: string;
    status: 'started' | 'received' | 'refunded';
    due_at: string;
    received_at: string | null;
    refunded_at: string | null;
    refund_destination: 'card' | 'wallet' | null;
    seller_return_method?: 'collect' | 'deliver' | null;
    returned_to_seller_at?: string | null;
  } | null;
  seller?: {
    respond_by: string;
    replied_at: string | null;
    position: 'matched' | 'partly' | null;
    position_label: string | null;
    reply: string | null;
    files: SellerFile[];
    accepted_at: string | null;
    second_review_requested_at: string | null;
    item_return: {
      method: 'collect' | 'deliver' | null;
      code: string;
      delivery_fee: number;
      free_days: number;
      returned_at: string | null;
      charge: { amount: number; status: string } | null;
    } | null;
  };
};

export type CaseDesk = TeamCase & {
  desk: {
    tab: CaseTab;
    chip: { label: string; tone: CaseTone };
    reason: string;
    held: number | null;
    due_at: string | null;
    seller_reply_by: string;
    opened_at: string | null;
    owner: { id: string; name: string } | null;
    buyer: { id: string; name: string; phone: string } | null;
    seller: {
      id: string;
      name: string | null;
      code: string;
      owner_name: string | null;
      rating: number | null;
      ratings: number;
      past_cases: number;
    } | null;
    listing: { condition: string | null; battery_health: number | null; images: string[] };
    hub_check: { passed: number; total: number; at: string | null; note: string | null; photos: string[] } | null;
    money: {
      buyer_paid: number;
      delivery_fee: number;
      seller_would_get: number;
      our_fee: number;
      payout_status: string | null;
      method: string | null;
      reference: string | null;
    };
    order: {
      id: string;
      order_number: string;
      bought_at: string | null;
      title: string;
      delivery_method: string;
      delivered_at: string | null;
    };
    timeline: { key: string; label: string; sub: string | null; at: string | null; state: 'done' | 'current' | 'upcoming' }[];
  };
};

export type MessageTo = 'buyer' | 'seller' | 'both';

export const caseApi = {
  queue: (tab: CaseTab, page = 1, limit = 10) =>
    request<CaseQueue>(`/admin/disputes/queue?tab=${tab}&page=${page}&limit=${limit}`),
  desk: (id: string) => request<{ data: CaseDesk }>(`/admin/disputes/${id}/desk`),
  take: (id: string) => request<{ data: CaseDesk; message?: string }>(`/admin/disputes/${id}/take`, { method: 'POST' }),
  message: (id: string, body: string, to: MessageTo) =>
    request<{ data: TeamCase }>(`/admin/disputes/${id}/messages`, { method: 'POST', body: JSON.stringify({ body, to }) }),
};
