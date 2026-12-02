import { request, type PageResult } from '@/api';

/**
 * Payouts & escrow (/admin/money): read-only views over money we already record. Paying, failing,
 * holding and releasing stay on their own routes (sellerPayoutsApi, adminApi.updateOrder).
 */

const q = (params: Record<string, string | number | undefined>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '' || (k === 'page' && v === 1)) continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

export type SellerLite = { id: string; code: string; name: string };
export type Step = { label: string; sub: string | null; at: string | null; state: 'done' | 'current' | 'upcoming' | 'failed' };

/* ---------------- Payouts ---------------- */

export type PayoutTab = 'due' | 'held' | 'paid' | 'failed' | 'refunds';

export type PayoutRow = {
  key: string;
  kind: 'order' | 'payout';
  order_id: string | null;
  order_number: string | null;
  title: string | null;
  more_orders: number;
  payout_id: string | null;
  reference: string | null;
  seller: SellerLite | null;
  sale: number | null;
  platform_fee: number | null;
  payout: number;
  status: 'due' | 'held' | 'paid' | 'failed' | 'refunded';
  why: string;
  can_pay_now: boolean;
  can_hold: boolean;
  can_release: boolean;
  with_paystack: boolean;
  account: { bank: string | null; last4: string | null; name: string | null } | null;
  at: string | null;
};

export type PaystackMode = 'live' | 'test' | 'not_set';

export type PayoutsSummary = {
  stats: {
    held_in_escrow: { amount: number; orders: number };
    due_to_sellers: { amount: number; payouts: number; orders: number };
    paid_this_week: { amount: number; payouts: number };
    refunded_this_week: { amount: number; orders: number };
  };
  counts: Record<PayoutTab, number>;
  automatic: boolean;
  next_run_at: string;
  run_hour: number;
  paystack: { mode: PaystackMode; configured: boolean };
};

export type PayoutDetail = {
  id: string;
  reference: string;
  status: 'sending' | 'paid' | 'failed';
  amount: number;
  order_count: number;
  scheduled_for: string;
  run: string;
  created_at: string;
  paid_at: string | null;
  failure_reason: string | null;
  with_paystack: boolean;
  transfer_state: 'queued' | 'starting' | 'sent' | null;
  can_mark: boolean;
  automatic: boolean;
  next_run_at: string;
  seller: SellerLite & { email: string | null };
  totals: { sales: number; platform_fees: number; charges: number; paid_to_seller: number };
  orders: { id: string; order_number: string; title: string | null; sale: number; platform_fee: number; to_seller: number }[];
  orders_from_audit: boolean;
  charges: { id: string; reason: string; amount: number; order_number: string | null }[];
  transfer: {
    bank: string | null;
    account_name: string | null;
    account_last4: string | null;
    name_check: 'matches' | 'differs' | 'unknown';
    business_name: string | null;
    transfer_code: string | null;
    bank_reference: string | null;
    reference: string;
    paystack_reference: string | null;
  };
  timeline: Step[];
};

/* ---------------- Runs ---------------- */

export type RunCheck = { ok: boolean; code: string; label: string };

export type Runs = {
  next_run_at: string;
  last_run_at: string;
  automatic: boolean;
  run_hour: number;
  every_day: boolean;
  preview: {
    sellers: number;
    included: number;
    total: number;
    charges: number;
    left_out: number;
    rows: {
      seller: SellerLite;
      orders: { id: string; order_number: string }[];
      gross: number;
      amount: number;
      charges: number;
      bank: string | null;
      last4: string | null;
      check: RunCheck;
    }[];
  };
  recent: { slot: string; payouts: number; total: number; paid: number; failed: number; sending: number; sent_by: string[] }[];
};

/* ---------------- Ledger ---------------- */

export type LedgerFilter = 'all' | 'in' | 'out' | 'fees';
export type LedgerKind = 'payment_in' | 'refund' | 'payout' | 'seller_charges' | 'platform_fee' | 'delivery_fee';

export type LedgerEntry = {
  id: string;
  at: string;
  kind: LedgerKind;
  group: 'in' | 'out' | 'fees';
  amount: number;
  order_id: string | null;
  order_number: string | null;
  more_orders: number;
  reference: string | null;
  detail: string;
  payout_id: string | null;
  balance: number;
};

export type LedgerPage = PageResult<LedgerEntry> & {
  counts: Record<LedgerFilter, number>;
  stats: {
    in_escrow: number;
    orders_waiting: number;
    money_in_today: number;
    payments_today: number;
    fees_this_month: number;
    paystack_costs: number | null;
  };
};

/* ---------------- Reconciliation ---------------- */

export type Tally = { count: number; amount: number };

export type Reconciliation = {
  connected: boolean;
  mode: PaystackMode;
  days: string[];
  day: string;
  ours: {
    day: string;
    payments: Record<'card' | 'bank_transfer' | 'ussd' | 'wallet' | 'other', Tally>;
    through_paystack: Tally;
    payouts: Tally;
    refunds: Tally;
    fees: Tally;
  };
  needs: string[];
};

/* ---------------- Settings ---------------- */

export type PaymentSettings = {
  paystack: {
    mode: PaystackMode;
    keys_match: boolean | null;
    public_key: string | null;
    secret_key: string | null;
    webhook_url: string | null;
    webhook_path: string;
    webhook_last_event_at: string | null;
    payouts_live: boolean;
  };
  methods: { key: string; label: string; note: string; on: boolean }[];
  schedule: {
    run_hour: number;
    time_zone: string;
    every_day: boolean;
    smallest_payout: number;
    auto_release_hours: number;
    pay_window_hours: number;
    first_payout_hold_hours: number | null;
    pause_after_account_change_days: number;
  };
  limits: { payout_over: number | null; run_over: number | null; refund_over: number | null };
};

/* ---------------- Refunds ---------------- */

export type RefundTab = 'waiting' | 'processing' | 'done' | 'failed';

export type RefundRow = {
  key: string;
  code: string;
  status: RefundTab;
  at: string | null;
  order: { id: string; number: string; title: string | null } | null;
  buyer: { id: string; name: string } | null;
  reason: string;
  amount: number;
  method: string | null;
  destination: 'card' | 'wallet' | null;
  case: { id: string; number: string } | null;
  seller_payout: number | null;
};

export type RefundsPage = PageResult<RefundRow> & {
  counts: Record<RefundTab, number>;
  stats: {
    waiting: { amount: number; count: number };
    processing: { amount: number; count: number };
    refunded_this_week: { amount: number; count: number; buyers: number };
    taken_from_sellers_this_week: { amount: number; count: number };
  };
};

export type RefundDetail = RefundRow & {
  kind: 'case' | 'hub' | 'team' | 'extra_payment';
  asked_by: string;
  seller: SellerLite | null;
  order_detail: {
    id: string;
    number: string;
    title: string | null;
    total: number;
    sale: number;
    platform_fee: number;
    delivery_fee: number;
    seller_payout: number;
    payout_status: string | null;
    buyer_email: string | null;
  } | null;
  case_detail: { id: string; number: string; type: string; findings: string | null; opened_at: string | null; decided_at: string | null } | null;
  payment: { method: string | null; reference: string | null; paid_at: string | null; amount: number } | null;
  refund: {
    destination: 'card' | 'wallet' | null;
    reference: string | null;
    paystack_status: string | null;
    refunded_at: string | null;
    received_at: string | null;
    return_status: string | null;
    return_method: string | null;
  };
  split: { back_to_buyer: number; from_seller_payout: number; from_fee: number; from_delivery: number; unused_payment: number };
  item: string | null;
  error: string | null;
  timeline: Step[];
};

type Data<T> = { success: boolean; data: T; message?: string };

export const moneyApi = {
  payoutsSummary: () => request<Data<PayoutsSummary>>('/admin/money/payouts/summary').then(r => r.data),
  payouts: (tab: PayoutTab, page: number, search?: string) =>
    request<PageResult<PayoutRow>>(`/admin/money/payouts${q({ tab, page, search: search?.trim() })}`),
  payout: (id: string) => request<Data<PayoutDetail>>(`/admin/money/payouts/${encodeURIComponent(id)}`).then(r => r.data),
  emailStatement: (id: string) =>
    request<Data<{ sent_to: string; reference: string }>>(`/admin/money/payouts/${encodeURIComponent(id)}/statement`, { method: 'POST' }).then(
      r => r.data
    ),
  runs: () => request<Data<Runs>>('/admin/money/runs').then(r => r.data),
  ledger: (filter: LedgerFilter, page: number, search?: string) =>
    request<LedgerPage>(`/admin/money/ledger${q({ filter: filter === 'all' ? undefined : filter, page, search: search?.trim() })}`),
  exportLedger: (filter: LedgerFilter, search?: string) =>
    request<Data<{ filename: string; rows: number; csv: string }>>(
      `/admin/money/ledger/export${q({ filter: filter === 'all' ? undefined : filter, search: search?.trim() })}`
    ).then(r => r.data),
  reconciliation: (day?: string) => request<Data<Reconciliation>>(`/admin/money/reconciliation${q({ day })}`).then(r => r.data),
  settings: () => request<Data<PaymentSettings>>('/admin/money/settings').then(r => r.data),
  refunds: (tab: RefundTab, page: number, search?: string) =>
    request<RefundsPage>(`/admin/money/refunds${q({ tab, page, search: search?.trim() })}`),
  refund: (key: string) => request<Data<RefundDetail>>(`/admin/money/refunds/${encodeURIComponent(key)}`).then(r => r.data),
};
