import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { getStoredUser } from './api';
import { AdminShell } from './components/shell/AdminShell';
import { ConfirmDialogProvider } from './components/ConfirmDialogProvider';
import { PageSkeleton } from './components/states';
import { LocalBusinessJsonLd } from './components/Seo';
import { RequireArea } from './components/RequireArea';
import { AccessProvider, useAccess } from './lib/access';
import type { AdminArea } from '@gadget-bidding/shared';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';

const LoginPage = lazy(() =>
  import('./pages/LoginPage').then(m => ({ default: m.LoginPage }))
);
const OverviewPage = lazy(() =>
  import('./pages/OverviewPage').then(m => ({ default: m.OverviewPage }))
);
const ForgotPasswordPage = lazy(() =>
  import('./pages/ForgotPasswordPage').then(m => ({ default: m.ForgotPasswordPage }))
);
const TasksPage = lazy(() =>
  import('./pages/TasksPage').then(m => ({ default: m.TasksPage }))
);
const ReportsPage = lazy(() =>
  import('./pages/ReportsPage').then(m => ({ default: m.ReportsPage }))
);
const SellerApplicationsPage = lazy(() =>
  import('./pages/SellerApplicationsPage').then(m => ({ default: m.SellerApplicationsPage }))
);
const RulesPage = lazy(() =>
  import('./pages/RulesPage').then(m => ({ default: m.RulesPage }))
);
const TeamPage = lazy(() =>
  import('./pages/settings/TeamPage').then(m => ({ default: m.TeamPage }))
);
const InvitePage = lazy(() =>
  import('./pages/settings/InvitePage').then(m => ({ default: m.InvitePage }))
);
const MemberPage = lazy(() =>
  import('./pages/settings/MemberPage').then(m => ({ default: m.MemberPage }))
);
const RolesPage = lazy(() =>
  import('./pages/settings/RolesPage').then(m => ({ default: m.RolesPage }))
);
const AccountPage = lazy(() =>
  import('./pages/settings/AccountPage').then(m => ({ default: m.AccountPage }))
);
const InviteAcceptPage = lazy(() =>
  import('./pages/InviteAcceptPage').then(m => ({ default: m.InviteAcceptPage }))
);
const GadgetsPage = lazy(() =>
  import('./pages/GadgetsPage').then(m => ({ default: m.GadgetsPage }))
);
const DeviceModelsPage = lazy(() =>
  import('./pages/DeviceModelsPage').then(m => ({ default: m.DeviceModelsPage }))
);
const OrdersPage = lazy(() =>
  import('./pages/OrdersPage').then(m => ({ default: m.OrdersPage }))
);
const BackofficePage = lazy(() =>
  import('./pages/BackofficePage').then(m => ({ default: m.BackofficePage }))
);
const HubIndex = lazy(() => import('./pages/hub/CheckInOutPage').then(m => ({ default: m.HubIndex })));
const HubStockPage = lazy(() => import('./pages/hub/HubStockPage').then(m => ({ default: m.HubStockPage })));
const RidersPage = lazy(() => import('./pages/hub/RidersPage').then(m => ({ default: m.RidersPage })));
const HubOrderPage = lazy(() => import('./pages/hub/HubOrderPage').then(m => ({ default: m.HubOrderPage })));
const DisputeCasePage = lazy(() => import('./pages/DisputeCasePage').then(m => ({ default: m.DisputeCasePage })));
const PeoplePage = lazy(() =>
  import('./pages/people/PeoplePage').then(m => ({ default: m.PeoplePage }))
);
const BuyerDetailPage = lazy(() =>
  import('./pages/people/BuyerDetailPage').then(m => ({ default: m.BuyerDetailPage }))
);
const SellerDetailPage = lazy(() =>
  import('./pages/people/SellerDetailPage').then(m => ({ default: m.SellerDetailPage }))
);
const AuctionsPage = lazy(() =>
  import('./pages/AuctionsPage').then(m => ({ default: m.AuctionsPage }))
);
const AuctionDetailPage = lazy(() =>
  import('./pages/live-auctions/AuctionDetailPage').then(m => ({ default: m.AuctionDetailPage }))
);
const ListingDetailPage = lazy(() =>
  import('./pages/listing-review/ListingDetailPage').then(m => ({ default: m.ListingDetailPage }))
);
const DisputesPage = lazy(() =>
  import('./pages/DisputesPage').then(m => ({ default: m.DisputesPage }))
);
const PaymentsPage = lazy(() =>
  import('./pages/PaymentsPage').then(m => ({ default: m.PaymentsPage }))
);
const PayoutsPage = lazy(() =>
  import('./pages/PayoutsPage').then(m => ({ default: m.PayoutsPage }))
);
const PayoutDetailPage = lazy(() =>
  import('./pages/money/PayoutDetailPage').then(m => ({ default: m.PayoutDetailPage }))
);
const PayoutRunsPage = lazy(() =>
  import('./pages/money/RunsPage').then(m => ({ default: m.RunsPage }))
);
const RefundsPage = lazy(() =>
  import('./pages/money/RefundsPage').then(m => ({ default: m.RefundsPage }))
);
const RefundDetailPage = lazy(() =>
  import('./pages/money/RefundDetailPage').then(m => ({ default: m.RefundDetailPage }))
);
const EscrowLedgerPage = lazy(() =>
  import('./pages/money/LedgerPage').then(m => ({ default: m.LedgerPage }))
);
const ReconciliationPage = lazy(() =>
  import('./pages/money/ReconciliationPage').then(m => ({ default: m.ReconciliationPage }))
);
const PaymentSettingsPage = lazy(() =>
  import('./pages/money/PaymentSettingsPage').then(m => ({ default: m.PaymentSettingsPage }))
);
const AuditPage = lazy(() =>
  import('./pages/AuditPage').then(m => ({ default: m.AuditPage }))
);
const SupportPage = lazy(() =>
  import('./pages/SupportPage').then(m => ({ default: m.SupportPage }))
);
const NotificationsPage = lazy(() =>
  import('./pages/NotificationsPage').then(m => ({
    default: m.NotificationsPage,
  }))
);
const NotFoundPage = lazy(() =>
  import('./pages/NotFoundPage').then(m => ({ default: m.NotFoundPage }))
);

/** While a page's code loads: placeholders shaped like a page (inside the shell, "› Loading"). */
function PageFallback() {
  return <PageSkeleton />;
}

/** Outside the shell (sign-in, 404 when signed out): nothing to shape yet. */
function BareFallback() {
  return <div className="min-h-svh" aria-busy aria-label="Loading" />;
}

function RequireAdmin({ children }: { children: React.ReactNode }) {
  const user = getStoredUser();
  const token = localStorage.getItem('gb_admin_token');
  if (!token || !user || user.role !== 'admin') {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

/**
 * Users › Buyers (/buyers), Sellers (/sellers) and Suspended (/users/suspended). All three routes render
 * this same element, so switching tabs keeps the page (stats, tabs, search) and only the table changes.
 * On /sellers, admin notifications (?application=<id>) and the old Seller KYB queue (?kyb=pending&seller=<user id>)
 * open Seller applications instead; ?seller=<id> opens that seller.
 */
function PeopleEntry() {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  if (pathname === '/sellers') {
    const application = params.get('application');
    const kyb = params.get('kyb') === 'pending';
    const seller = params.get('seller');
    if (!application && !kyb && seller) return <Navigate to={`/sellers/${encodeURIComponent(seller)}`} replace />;
    if (application || kyb) {
      const next = new URLSearchParams();
      if (application) next.set('application', application);
      else if (seller) next.set('seller', seller);
      const qs = next.toString();
      return <Navigate to={`/sellers/applications${qs ? `?${qs}` : ''}`} replace />;
    }
  }
  const tab = pathname === '/sellers' ? 'sellers' : pathname === '/users/suspended' ? 'suspended' : 'buyers';
  return <PeoplePage tab={tab} />;
}

/** Signed in: the 404 sits in the dashboard with a search. Signed out: a plain page that points to sign-in. */
function NotFoundEntry() {
  const user = getStoredUser();
  if (user?.role === 'admin' && localStorage.getItem('gb_admin_token')) {
    return (
      <Guard>
        <NotFoundPage />
      </Guard>
    );
  }
  return <NotFoundPage signedOut />;
}

function Guard({ children, area }: { children: React.ReactNode; area?: AdminArea | AdminArea[] }) {
  return (
    <RequireAdmin>
      <AccessProvider>
        <AdminShell>
          <Suspense fallback={<PageFallback />}>{area ? <RequireArea area={area}>{children}</RequireArea> : children}</Suspense>
        </AdminShell>
      </AccessProvider>
    </RequireAdmin>
  );
}

/** /settings opens Team for people who can see it, otherwise My account. */
function SettingsIndex() {
  const { me, ready, can } = useAccess();
  if (!me && !ready) return <PageFallback />;
  return <Navigate to={can('team') ? '/settings/team' : '/settings/account'} replace />;
}

export function App() {
  return (
    <TooltipProvider>
      <ConfirmDialogProvider>
        <LocalBusinessJsonLd />
        <Suspense fallback={<BareFallback />}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/invite/:token" element={<InviteAcceptPage />} />
            <Route path="/" element={<Guard><OverviewPage /></Guard>} />
            <Route path="/tasks" element={<Guard><TasksPage /></Guard>} />
            <Route path="/notifications" element={<Guard><NotificationsPage /></Guard>} />

            {/* Queues: each needs its area in the person's role (Settings › Roles & permissions). */}
            <Route path="/sellers/applications" element={<Guard area="seller_kyb"><SellerApplicationsPage /></Guard>} />
            <Route path="/gadgets" element={<Guard area="listings"><GadgetsPage /></Guard>} />
            <Route path="/gadgets/:id" element={<Guard area="listings"><ListingDetailPage /></Guard>} />
            <Route path="/reports" element={<Guard area="listings"><ReportsPage /></Guard>} />
            <Route path="/backoffice" element={<Guard area="inspections"><HubIndex /></Guard>} />
            <Route path="/backoffice/stock" element={<Guard area="inspections"><HubStockPage /></Guard>} />
            <Route path="/backoffice/riders" element={<Guard area="inspections"><RidersPage /></Guard>} />
            <Route path="/backoffice/queue" element={<Guard area="inspections"><BackofficePage /></Guard>} />
            <Route path="/backoffice/orders/:id" element={<Guard area="inspections"><HubOrderPage /></Guard>} />
            <Route path="/disputes" element={<Guard area="disputes"><DisputesPage /></Guard>} />
            <Route path="/disputes/:id" element={<Guard area="disputes"><DisputeCasePage /></Guard>} />
            <Route path="/support" element={<Guard area="disputes"><SupportPage /></Guard>} />
            <Route path="/auctions" element={<Guard area="auctions"><AuctionsPage /></Guard>} />
            <Route path="/auctions/:id" element={<Guard area="auctions"><AuctionDetailPage /></Guard>} />
            <Route path="/payouts" element={<Guard area="payouts"><PayoutsPage /></Guard>} />
            <Route path="/payouts/:id" element={<Guard area="payouts"><PayoutDetailPage /></Guard>} />
            <Route path="/payout-runs" element={<Guard area="payouts"><PayoutRunsPage /></Guard>} />
            <Route path="/refunds" element={<Guard area="refunds"><RefundsPage /></Guard>} />
            <Route path="/refunds/:key" element={<Guard area="refunds"><RefundDetailPage /></Guard>} />
            <Route path="/escrow-ledger" element={<Guard area="payouts"><EscrowLedgerPage /></Guard>} />
            <Route path="/reconciliation" element={<Guard area="payouts"><ReconciliationPage /></Guard>} />
            <Route path="/payment-settings" element={<Guard area="payouts"><PaymentSettingsPage /></Guard>} />
            <Route path="/payments" element={<Guard area="payouts"><PaymentsPage /></Guard>} />
            <Route path="/orders" element={<Guard area={['payouts', 'inspections']}><OrdersPage /></Guard>} />

            {/* Users */}
            <Route path="/buyers" element={<Guard area="users"><PeopleEntry /></Guard>} />
            <Route path="/buyers/:id" element={<Guard area="users"><BuyerDetailPage /></Guard>} />
            <Route path="/sellers/:id" element={<Guard area="users"><SellerDetailPage /></Guard>} />
            <Route path="/users/suspended" element={<Guard area="users"><PeopleEntry /></Guard>} />
            <Route path="/sellers" element={<Guard area="users"><PeopleEntry /></Guard>} />
            <Route path="/users" element={<Navigate to="/buyers" replace />} />

            {/* Settings */}
            <Route path="/rules" element={<Guard area="rules"><RulesPage /></Guard>} />
            <Route path="/device-models" element={<Guard area="rules"><DeviceModelsPage /></Guard>} />
            <Route path="/audit" element={<Guard area="audit"><AuditPage /></Guard>} />
            <Route path="/settings" element={<Guard><SettingsIndex /></Guard>} />
            <Route path="/settings/team" element={<Guard area="team"><TeamPage /></Guard>} />
            <Route path="/settings/team/:id" element={<Guard area="team"><MemberPage /></Guard>} />
            <Route path="/settings/invite" element={<Guard area="team"><InvitePage /></Guard>} />
            <Route path="/settings/roles" element={<Guard area="team"><RolesPage /></Guard>} />
            <Route path="/settings/account" element={<Guard><AccountPage /></Guard>} />
            <Route path="/admins" element={<Navigate to="/settings/team" replace />} />

            <Route path="/404" element={<NotFoundEntry />} />
            <Route path="*" element={<NotFoundEntry />} />
          </Routes>
        </Suspense>
      </ConfirmDialogProvider>
      <Toaster />
    </TooltipProvider>
  );
}
