import type { LucideIcon } from 'lucide-react';
import {
  Bell,
  Box,
  CircleCheck,
  FileText,
  Flag,
  ShieldAlert,
  Gavel,
  IdCard,
  KeyRound,
  LayoutGrid,
  ListChecks,
  Camera,
  ScrollText,
  Settings,
  Smartphone,
  Users,
  Wallet,
} from 'lucide-react';
import type { AdminArea } from '@gadget-bidding/shared';
import type { QueueCounts } from '@/api';

/**
 * One map for the rail, the sidebar, the header breadcrumb and the pill sub-nav,
 * so every existing page stays one click away.
 */

export type Tint = 'blue' | 'violet' | 'amber' | 'red' | 'teal' | 'green';

export const TINTS: Record<Tint, { bg: string; fg: string; solid: string }> = {
  blue: { bg: '#F1F5FF', fg: '#3E6AF0', solid: '#4F7BFF' },
  violet: { bg: '#F5F2FF', fg: '#7C68E8', solid: '#9B87F5' },
  amber: { bg: '#FFF6EE', fg: '#DB7A2E', solid: '#F2A15A' },
  red: { bg: '#FDF0F2', fg: '#D9536A', solid: '#EE7A8E' },
  teal: { bg: '#E6F7F7', fg: '#0E8B8A', solid: '#3DB8B6' },
  green: { bg: '#EEF9F2', fg: '#2E9E5E', solid: '#4CC07D' },
};

export type NavItem = {
  key: string;
  label: string;
  to: string;
  icon: LucideIcon;
  /** Paths that light this item up. */
  match: string[];
  count?: Exclude<keyof QueueCounts, 'overdue' | 'targets'> | 'tasks';
  tint?: Tint;
  group: 'main' | 'queues' | 'settings';
  /** The role needs view on one of these to see it (Settings › Roles & permissions). Unset: everyone. */
  area?: AdminArea | AdminArea[];
};

/** Every page under Payouts & escrow (Payments and Orders stay reachable from Overview and links). */
const MONEY_PATHS = ['/payouts', '/payout-runs', '/refunds', '/escrow-ledger', '/reconciliation', '/payment-settings', '/payments', '/orders'];

export const NAV: NavItem[] = [
  { key: 'overview', label: 'Overview', to: '/', icon: LayoutGrid, match: ['/'], group: 'main' },
  { key: 'updates', label: 'Updates', to: '/notifications', icon: FileText, match: ['/notifications'], count: 'unread_notifications', group: 'main' },
  { key: 'tasks', label: 'My tasks', to: '/tasks', icon: CircleCheck, match: ['/tasks'], count: 'tasks', group: 'main' },
  { key: 'users', label: 'Users', to: '/buyers', icon: Users, match: ['/buyers', '/sellers', '/users'], group: 'main', area: 'users' },

  { key: 'kyb', label: 'Seller KYB', to: '/sellers/applications', icon: IdCard, match: ['/sellers/applications'], count: 'kyb', tint: 'violet', group: 'queues', area: 'seller_kyb' },
  { key: 'listings', label: 'Listing review', to: '/gadgets?status=pending', icon: Camera, match: ['/gadgets'], count: 'listing_review', tint: 'blue', group: 'queues', area: 'listings' },
  { key: 'hub', label: 'Inspection hub', to: '/backoffice', icon: Box, match: ['/backoffice'], count: 'inspection_hub', tint: 'amber', group: 'queues', area: 'inspections' },
  { key: 'disputes', label: 'Disputes', to: '/disputes', icon: Flag, match: ['/disputes', '/support'], count: 'disputes', tint: 'red', group: 'queues', area: 'disputes' },
  { key: 'reports', label: 'Listing reports', to: '/reports', icon: ShieldAlert, match: ['/reports'], count: 'listing_reports', tint: 'red', group: 'queues', area: 'listings' },
  { key: 'auctions', label: 'Live auctions', to: '/auctions', icon: Gavel, match: ['/auctions'], tint: 'teal', group: 'queues', area: 'auctions' },
  { key: 'money', label: 'Payouts & escrow', to: '/payouts', icon: Wallet, match: MONEY_PATHS, tint: 'green', group: 'queues', area: 'payouts' },

  { key: 'rules', label: 'Fees & rules', to: '/rules', icon: ListChecks, match: ['/rules'], group: 'settings', area: 'rules' },
  { key: 'device-models', label: 'Device models', to: '/device-models', icon: Smartphone, match: ['/device-models'], group: 'settings', area: 'rules' },
  { key: 'audit', label: 'Audit logs', to: '/audit', icon: ScrollText, match: ['/audit'], group: 'settings', area: 'audit' },
  { key: 'roles', label: 'Roles & permissions', to: '/settings/roles', icon: KeyRound, match: ['/settings/roles'], group: 'settings', area: 'team' },
  { key: 'settings', label: 'Settings', to: '/settings', icon: Settings, match: ['/settings'], group: 'settings' },
];

export const NOTIFICATIONS_ICON = Bell;

export type SubNavItem = {
  label: string;
  to: string;
  /** Lit for these addresses too (Team stays lit on a team member's page). */
  also?: string[];
  area?: AdminArea | AdminArea[];
  need?: 'view' | 'manage';
  /** Lit only on this exact address (the hub's /backoffice, which every hub page starts with). */
  end?: boolean;
};

/** Sibling pages reached with pills under the header (design guide: Money and Team areas). */
export const SUB_NAV: { match: string[]; items: SubNavItem[] }[] = [
  {
    match: MONEY_PATHS,
    items: [
      { label: 'Payouts', to: '/payouts', area: 'payouts' },
      { label: 'Payout runs', to: '/payout-runs', area: 'payouts' },
      { label: 'Refunds', to: '/refunds', area: 'refunds' },
      { label: 'Escrow ledger', to: '/escrow-ledger', area: 'payouts' },
      { label: 'Reconciliation', to: '/reconciliation', area: 'payouts' },
      { label: 'Payment settings', to: '/payment-settings', area: 'payouts' },
    ],
  },
  {
    match: ['/backoffice'],
    items: [
      { label: 'Check in / out', to: '/backoffice', area: 'inspections', end: true },
      { label: 'Hub stock', to: '/backoffice/stock', area: 'inspections' },
      { label: 'Riders & deliveries', to: '/backoffice/riders', area: 'inspections' },
      { label: 'Inspection queue', to: '/backoffice/queue', area: 'inspections' },
    ],
  },
  {
    match: ['/disputes', '/support'],
    items: [
      { label: 'Disputes', to: '/disputes' },
      { label: 'Support chats', to: '/support' },
    ],
  },
  {
    match: ['/settings'],
    items: [
      { label: 'Team', to: '/settings/team', area: 'team' },
      { label: 'Invite', to: '/settings/invite', area: 'team', need: 'manage' },
      { label: 'Roles & permissions', to: '/settings/roles', area: 'team' },
      { label: 'My account', to: '/settings/account' },
    ],
  },
];

/** The pill group for an address (prefix match, so /settings/team/<id> keeps Settings' pills). */
export const subNavFor = (pathname: string) =>
  SUB_NAV.find(g => g.match.some(m => pathname === m || pathname.startsWith(`${m}/`)));

const GROUP_LABEL: Record<NavItem['group'], string | null> = {
  main: null,
  queues: 'Queues',
  settings: 'Settings',
};

/** The nav item for a path, with the KYB queue (seller applications) winning over Users › Sellers. */
export function activeItem(pathname: string, search: string): NavItem | undefined {
  if (
    pathname === '/sellers/applications' ||
    (pathname === '/sellers' && new URLSearchParams(search).get('kyb') === 'pending')
  ) {
    return NAV.find(n => n.key === 'kyb');
  }
  if (pathname === '/') return NAV[0];
  return NAV.find(n => n.match.some(m => m !== '/' && (pathname === m || pathname.startsWith(`${m}/`))));
}

const PAGE_TITLES: Record<string, string> = {
  '/payout-runs': 'Payout runs',
  '/refunds': 'Refunds',
  '/escrow-ledger': 'Escrow ledger',
  '/reconciliation': 'Reconciliation',
  '/payment-settings': 'Payment settings',
  '/payments': 'Payments',
  '/orders': 'Orders',
  '/support': 'Support chats',
};

const SETTINGS_TITLES: [string, string][] = [
  ['/settings/team', 'Team'],
  ['/settings/invite', 'Invite'],
  ['/settings/account', 'My account'],
];

/** Breadcrumb for the panel header: group › section › page. */
export function crumbsFor(pathname: string, search: string): string[] {
  const item = activeItem(pathname, search);
  if (!item) return ['Not found'];
  // Settings › Team (› Ngozi Eze), Settings › Invite, Settings › My account.
  if (item.key === 'settings') {
    const page = SETTINGS_TITLES.find(([p]) => pathname === p || pathname.startsWith(`${p}/`))?.[1];
    return page ? ['Settings', page] : ['Settings'];
  }
  const crumbs: string[] = [];
  const group = GROUP_LABEL[item.group];
  if (group) crumbs.push(group);
  crumbs.push(item.label);
  // A detail page (/refunds/<id>) keeps its list's name; the page adds its own last crumb.
  const page = PAGE_TITLES[pathname] ?? (pathname.startsWith('/refunds/') ? PAGE_TITLES['/refunds'] : undefined);
  if (page && page !== item.label && !(item.key === 'kyb' && pathname === '/sellers')) crumbs.push(page);
  return crumbs;
}
