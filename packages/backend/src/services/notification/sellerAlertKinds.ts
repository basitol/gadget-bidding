/**
 * What a seller alert is about (data.kind, or its type for older alerts) and which tab of the seller
 * app's feed it sits under. Shared by the feed (seller/sellerAlerts.ts) and by createNotification,
 * which sends the store's alerts to its staff too (never the money ones). No imports, so both can
 * use it without a cycle.
 */

export type FeedFilter = 'all' | 'sales' | 'listings' | 'money';
export type Category = 'sales' | 'listings' | 'money' | 'other';

/** What an alert is about. New alerts carry data.kind; older ones are read from their type. */
export const kindOf = (type: string, data: Record<string, any>): string => {
  if (data.kind) return String(data.kind);
  switch (type) {
    case 'payment_received':
      return 'sold';
    case 'listing_bid':
      return 'new_bid';
    case 'auction_won':
      return 'bidding_ended';
    case 'auction_lost':
    case 'auction_no_sale':
      return 'unsold';
    case 'auction_created':
      return 'approved';
    case 'dispute_opened':
    case 'dispute_updated':
      return data.disputeId ? 'case' : 'other';
    case 'order_delivered':
    case 'order_shipped':
    case 'fulfillment_updated':
      return 'order';
    case 'support_message':
      return 'support';
    case 'seller_application':
      return 'application';
    default:
      return 'other';
  }
};

export const CATEGORY: Record<string, Category> = {
  sold: 'sales',
  bidding_ended: 'sales',
  case: 'sales',
  hub_passed: 'sales',
  order: 'sales',
  new_bid: 'listings',
  changes: 'listings',
  turned_down: 'listings',
  approved: 'listings',
  unsold: 'listings',
  payout: 'money',
  payout_account: 'money',
};

/** Payouts and the payout account: the store owner's alone (staff never see them). */
export const isMoneyAlert = (type: string, data: Record<string, any>) =>
  type.startsWith('payout') || CATEGORY[kindOf(type, data)] === 'money';

/**
 * The store's work: sales, orders and the hub, listings and bids. These also go to the store's staff
 * (live and to their phones). Money, the owner's own support chat, their application and account
 * notices stay with the owner.
 */
export const isStoreWorkAlert = (type: string, data: Record<string, any>) => {
  const category = CATEGORY[kindOf(type, data)];
  return !isMoneyAlert(type, data) && (category === 'sales' || category === 'listings');
};
