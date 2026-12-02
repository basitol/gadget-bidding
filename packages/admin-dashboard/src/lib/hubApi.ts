import { request } from '@/api';

/**
 * Hub desk calls (/admin/hub) and the `hub` block on each admin order: how the item gets to the hub
 * (drop-off or a booked rider) and, after a failed check, what the seller chose. Plus the counter
 * (check in / out), the shelves, rider jobs and riders.
 */

export type HubRider = {
  slot: 'asap' | 'window';
  slot_start: string;
  slot_end: string;
  /** "Today, 12:00 – 1:00 pm" */
  label: string;
  contact_name: string;
  contact_phone: string;
  /** "Amaka Obi · 0800 000 0101" */
  contact: string;
  address: string;
  fee: number;
  booked_at: string;
};

export type OrderHub = {
  method: 'dropoff' | 'rider' | null;
  checklist_at: string | null;
  rider: HubRider | null;
  failed: boolean;
  failed_choice: 'collect' | 'deliver' | 'second_check' | null;
  failed_choice_at: string | null;
  second_check_at: string | null;
  second_check_pending: boolean;
  /** "CL-20910" when the check failed. */
  collect_code: string | null;
  collect_by: string | null;
  returned_at: string | null;
};

export type HubTone = 'info' | 'ok' | 'warn' | 'danger' | 'neutral' | 'violet';
export type JobKind = 'pickup' | 'delivery' | 'return';
export type JobStatus = 'needs_rider' | 'assigned' | 'out' | 'done';
export type HubWindow = { start: string; end: string; label: string; times?: string };

/** GET /admin/hub/orders/:id */
export type HubOrder = {
  id: string;
  order_number: string;
  created_at: string | null;
  stage: { label: string; tone: HubTone };
  fulfillment_status: string | null;
  item: { gadget_id: string; title: string; image: string | null; images: string[]; condition: string } | null;
  sale: { item_price: number; bids: number };
  money: {
    buyer_paid: number;
    delivery_fee: number;
    platform_fee: number;
    seller_payout: number;
    payout_status: string | null;
    payout_paid_at: string | null;
  };
  payment: {
    status: string | null;
    method: string | null;
    gateway: string | null;
    reference: string | null;
    in_escrow: boolean;
    buyer_confirmed_at: string | null;
  };
  seller: { id: string; name: string; owner_name: string; code: string; shop: string | null; phone: string | null } | null;
  buyer: { id: string; name: string; phone: string; city: string | null } | null;
  delivery: { method: 'delivery' | 'pickup'; address: Record<string, any> | null; tracking_number: string | null };
  inspection: {
    checks: { key: string; label: string; passed: boolean }[];
    passed: number;
    total: number;
    note: string | null;
    at: string;
    by: string | null;
    all_passed: boolean;
  } | null;
  checklist: { key: string; label: string; listing_says: string }[];
  can_inspect: boolean;
  hub: OrderHub;
  shelf: string | null;
  events: { kind: string; status: string; at: string }[];
  charges: { id: string; reason: string; amount: number; status: string; created_at: string; applied_at: string | null }[];
  jobs: { kind: JobKind; number: string; status: JobStatus; rider: { id: string; name: string } | null; window: HubWindow | null }[];
  handovers: {
    id: string;
    kind: 'dropoff' | 'collection';
    person_role: 'owner' | 'staff' | 'buyer' | 'rider';
    person_name: string;
    id_checked: boolean;
    by: string | null;
    at: string;
  }[];
  case: { id: string; case_number: string; status: string | null; open: boolean } | null;
  staff: { id: string; name: string; phone: string; id_type: string | null; code: string | null; joined: boolean }[];
};

export type CounterMode = 'dropoff' | 'collection';
export type CounterPerson = {
  key: string;
  role: 'owner' | 'staff' | 'buyer' | 'rider';
  ref: string | null;
  name: string;
  sub: string;
  chip: string;
  code: string | null;
};
/** GET /admin/hub/counter */
export type CounterMatch = {
  order: {
    id: string;
    order_number: string;
    title: string;
    image: string | null;
    store: string | null;
    sold_at: string | null;
    collect_code: string | null;
    shelf: string | null;
  };
  mode: CounterMode;
  action: 'check_in' | 'buyer_collect' | 'seller_collect' | 'case_return_collect' | null;
  chip: string;
  blocked: string | null;
  people: CounterPerson[];
  who_note: string | null;
};

export type StockStage =
  | 'inspect'
  | 'failed'
  | 'ready_rider'
  | 'passed_pickup'
  | 'ready_pickup'
  | 'seller_collect'
  | 'seller_choosing';
export type StockFilter = 'inspect' | 'rider' | 'pickup' | 'collect';
export type StockRow = {
  order_id: string;
  order_number: string;
  title: string;
  image: string | null;
  store: string | null;
  sub: string;
  shelf: string | null;
  stage: StockStage;
  stage_label: string;
  tone: HubTone;
  filter: StockFilter | null;
  at_hub_since: string;
  days: number;
  at_hub_label: string;
  next: string;
  window: HubWindow | null;
  job_kind: JobKind | null;
  action: { kind: 'inspect' | 'ready_pickup' | 'hand_to_rider' | 'assign_rider' | 'collect' | 'open'; label: string; code?: string };
  /**
   * Waiting for the seller to collect: days waiting and hub storage (7 free days, then ₦1,000 a day,
   * charged to the seller; after 30 days we may dispose of it). Missing on older servers.
   */
  storage?: {
    since: string;
    days: number;
    free_until: string;
    kept_until: string;
    may_dispose: boolean;
    /** Charged so far (seller charges, pending or taken off a payout). */
    fee_so_far: number;
    days_charged: number;
  } | null;
};
/** GET /admin/hub/stock */
export type HubStock = {
  hub: { address: string };
  stats: {
    on_shelves: number;
    to_inspect: number;
    inspect_within_hours: number;
    going_out_today: { riders: number; pickups: number };
    over_week: number;
  };
  counts: Record<'all' | StockFilter, number>;
  rows: StockRow[];
};

export type RiderJobRow = {
  key: string;
  order_id: string;
  order_number: string;
  number: string;
  kind: JobKind;
  title: string;
  from: string;
  to: string;
  window: HubWindow | null;
  window_editable: boolean;
  rider: { id: string; name: string } | null;
  status: JobStatus;
  status_label: string;
  tone: HubTone;
  out_at: string | null;
  done_at: string | null;
  on_time: boolean | null;
  case_number: string | null;
};
export type RiderRow = {
  id: string;
  name: string;
  phone: string;
  bike_plate: string | null;
  status: 'off' | 'on_job' | 'free';
  today: number;
  open_jobs: number;
};
/** GET /admin/hub/deliveries */
export type HubDeliveries = {
  stats: {
    jobs_today: number;
    deliveries: number;
    pickups: number;
    returns: number;
    need_rider: number;
    on_time_week: { on_time: number; total: number };
  };
  jobs: RiderJobRow[];
  riders: RiderRow[];
  windows: HubWindow[];
};

type Done<T = Record<string, unknown>> = { data: T; message?: string };
const post = <T,>(path: string, body?: unknown, method = 'POST') =>
  request<Done<T>>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const hubApi = {
  /** The rider has it: on its way to the hub (sent_to_backoffice). */
  riderCollected: (orderId: string) => post<{ id: string }>(`/admin/hub/orders/${orderId}/rider-collected`),
  /** A failed item went back to its seller (collected, or delivered to their shop). */
  handedBack: (orderId: string) => post<{ id: string }>(`/admin/hub/orders/${orderId}/handed-back`),

  order: (orderId: string) => request<{ data: HubOrder }>(`/admin/hub/orders/${orderId}`),
  setShelf: (orderId: string, shelf: string) => post(`/admin/hub/orders/${orderId}/shelf`, { shelf }, 'PUT'),

  counter: (mode: CounterMode, code: string) =>
    request<{ data: CounterMatch }>(`/admin/hub/counter?mode=${mode}&code=${encodeURIComponent(code)}`),
  recordHandover: (body: { order_id: string; mode: CounterMode; person: string; id_checked: true; shelf?: string }) =>
    post<{ order_number: string; person: string; action: string }>('/admin/hub/counter', body),

  stock: () => request<{ data: HubStock }>('/admin/hub/stock'),

  deliveries: () => request<{ data: HubDeliveries }>('/admin/hub/deliveries'),
  updateJob: (orderId: string, kind: JobKind, body: { rider_id?: string | null; window_start?: string | null }) =>
    post(`/admin/hub/jobs/${orderId}/${kind}`, body, 'PUT'),
  jobOut: (orderId: string, kind: JobKind) => post(`/admin/hub/jobs/${orderId}/${kind}/out`),
  jobDone: (orderId: string, kind: JobKind) => post(`/admin/hub/jobs/${orderId}/${kind}/done`),

  addRider: (body: { full_name: string; phone: string; bike_plate?: string }) => post('/admin/hub/riders', body),
  updateRider: (id: string, body: { off_today?: boolean; removed?: true }) => post(`/admin/hub/riders/${id}`, body, 'PATCH'),
};
