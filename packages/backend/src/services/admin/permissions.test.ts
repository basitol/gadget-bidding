/** Which area each admin route needs (services/admin/permissions.ts). New money routes must map to a money area. */
import { areasForRequest, checkAdminRequest, levelNeeded, type AdminAccess } from './permissions';

const base = '/api/v1/admin';

const access = (over: Partial<AdminAccess>): AdminAccess => ({
  role_id: 'r',
  is_super: false,
  permissions: {},
  two_factor: true,
  ...over,
});

describe('Payouts & escrow routes (/admin/money)', () => {
  it('refunds are Refunds; payouts, runs, ledger, reconciliation and settings are Escrow & payouts', () => {
    expect(areasForRequest('GET', `${base}/money/refunds`)).toEqual(['refunds']);
    expect(areasForRequest('GET', `${base}/money/refunds/o-8b0f7f0e-1c1d-4c55-9d8e-1f2a3b4c5d6e`)).toEqual(['refunds']);
    for (const p of ['payouts', 'payouts/summary', 'runs', 'ledger', 'ledger/export?filter=in', 'reconciliation', 'settings']) {
      expect(areasForRequest('GET', `${base}/money/${p}`)).toEqual(['payouts']);
    }
    expect(areasForRequest('POST', `${base}/money/payouts/8b0f7f0e-1c1d-4c55-9d8e-1f2a3b4c5d6e/statement`)).toEqual(['payouts']);
  });

  it('reading needs view; the statement email needs manage', () => {
    expect(levelNeeded('GET')).toBe('view');
    expect(levelNeeded('POST')).toBe('manage');
    const viewer = access({ permissions: { payouts: 'view' } });
    expect(checkAdminRequest(viewer, { method: 'GET', originalUrl: `${base}/money/ledger` })).toBeNull();
    expect(checkAdminRequest(viewer, { method: 'POST', originalUrl: `${base}/money/payouts/x/statement` })?.code).toBe('PERMISSION_DENIED');
  });

  it('money pages stay closed without 2-step', () => {
    const noTwoStep = access({ permissions: { payouts: 'manage', refunds: 'manage' }, two_factor: false });
    expect(checkAdminRequest(noTwoStep, { method: 'GET', originalUrl: `${base}/money/runs` })?.code).toBe('TWO_STEP_REQUIRED');
    expect(checkAdminRequest(noTwoStep, { method: 'GET', originalUrl: `${base}/money/refunds` })?.code).toBe('TWO_STEP_REQUIRED');
  });

  it('a payouts-only role can’t open refunds, and the other way round', () => {
    const payouts = access({ permissions: { payouts: 'manage' } });
    const refunds = access({ permissions: { refunds: 'manage' } });
    expect(checkAdminRequest(payouts, { method: 'GET', originalUrl: `${base}/money/refunds` })?.code).toBe('PERMISSION_DENIED');
    expect(checkAdminRequest(refunds, { method: 'GET', originalUrl: `${base}/money/ledger` })?.code).toBe('PERMISSION_DENIED');
    expect(checkAdminRequest(refunds, { method: 'GET', originalUrl: `${base}/money/refunds?tab=done` })).toBeNull();
  });
});

describe('Deleting an account for someone who asked (/admin/people/:id/delete-account)', () => {
  const url = `${base}/people/8b0f7f0e-1c1d-4c55-9d8e-1f2a3b4c5d6e/delete-account`;

  it('is Super admin only, even for a role that manages Users', () => {
    expect(areasForRequest('POST', url)).toBeNull();
    const users = access({ permissions: { users: 'manage' } });
    expect(checkAdminRequest(users, { method: 'POST', originalUrl: url })?.code).toBe('PERMISSION_DENIED');
    expect(checkAdminRequest(access({ is_super: true }), { method: 'POST', originalUrl: url })).toBeNull();
  });

  it('leaves the rest of a person’s page in Users', () => {
    expect(areasForRequest('POST', `${base}/people/8b0f7f0e-1c1d-4c55-9d8e-1f2a3b4c5d6e/password-reset`)).toEqual(['users']);
  });
});
