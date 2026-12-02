/**
 * Phones each account uses: the X-Device-Id header is hashed, malformed ones ignored, and the
 * write happens at most once an hour per account and phone. Matching across accounts runs in
 * Postgres and is proven by the payment E2E harness.
 */
const mockQueryRaw = jest.fn(async (..._args: unknown[]) => [{ inserted: false }] as unknown[]);
const mockUpsertFlag = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));
jest.mock('./risk.service', () => ({ upsertRiskFlag: (...args: unknown[]) => mockUpsertFlag(...args) }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { deviceHashFromHeader, flagLinkedAccounts, linkFlagReason, recordDevice } from './accountLinks';
import { hashDeviceId } from '../auth/trustedDevices';

const DEVICE = '6f1c1d2e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

describe('deviceHashFromHeader', () => {
  it('hashes the install id the same way 2-step trusted phones are stored', () => {
    expect(deviceHashFromHeader(DEVICE)).toBe(hashDeviceId(DEVICE));
    expect(deviceHashFromHeader(` ${DEVICE} `)).toBe(hashDeviceId(DEVICE));
    expect(deviceHashFromHeader(DEVICE)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores missing, short, long or odd values', () => {
    for (const bad of [undefined, '', 'short', 'x'.repeat(129), 'has spaces inside it', 'semi;colon-value', ['a', 'b']]) {
      expect(deviceHashFromHeader(bad)).toBeUndefined();
    }
  });
});

describe('recordDevice', () => {
  beforeEach(() => mockQueryRaw.mockClear());

  it('writes at most once an hour per account and phone', async () => {
    const t = Date.UTC(2026, 11, 2, 12);
    await recordDevice('user-1', 'hash-1', t);
    await recordDevice('user-1', 'hash-1', t + 30 * 60_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    await recordDevice('user-1', 'hash-1', t + 61 * 60_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    await recordDevice('user-2', 'hash-1', t + 61 * 60_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);
  });

  it('never throws, and tries again next time after a failure', async () => {
    const t = Date.UTC(2026, 11, 3, 12);
    mockQueryRaw.mockRejectedValueOnce(new Error('insert or update on table "user_devices" violates foreign key constraint'));
    await expect(recordDevice('user-3', 'hash-3', t)).resolves.toBeUndefined();
    await recordDevice('user-3', 'hash-3', t + 1000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  it('flags shared accounts the first time an account shows up on a phone', async () => {
    const t = Date.UTC(2026, 11, 4, 12);
    mockQueryRaw
      .mockResolvedValueOnce([{ inserted: true }]) // new row
      .mockResolvedValueOnce([{ user_id: 'user-4', kind: 'device', other_id: 'user-5' }]) // who shares with user-4
      .mockResolvedValueOnce([
        { user_id: 'user-4', kind: 'device', other_id: 'user-5' },
        { user_id: 'user-5', kind: 'device', other_id: 'user-4' },
      ]);
    await recordDevice('user-4', 'hash-4', t);
    expect(mockUpsertFlag).toHaveBeenCalledWith('user-4', 'shared_device', 'high', 'Uses the same phone as 1 other account.', 1);
    expect(mockUpsertFlag).toHaveBeenCalledWith('user-5', 'shared_device', 'high', 'Uses the same phone as 1 other account.', 1);
  });
});

describe('flagLinkedAccounts', () => {
  beforeEach(() => {
    mockQueryRaw.mockReset();
    mockUpsertFlag.mockClear();
  });

  it('does nothing for an account that shares nothing', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);
    await flagLinkedAccounts('user-1');
    expect(mockUpsertFlag).not.toHaveBeenCalled();
  });

  it('flags each kind of sharing separately, with how many accounts', async () => {
    mockQueryRaw.mockResolvedValueOnce([{ user_id: 'a', kind: 'card', other_id: 'b' }]).mockResolvedValueOnce([
      { user_id: 'a', kind: 'card', other_id: 'b' },
      { user_id: 'a', kind: 'phone', other_id: 'b' },
      { user_id: 'a', kind: 'phone', other_id: 'c' },
      { user_id: 'b', kind: 'card', other_id: 'a' },
    ]);
    await flagLinkedAccounts('a');
    expect(mockUpsertFlag).toHaveBeenCalledWith('a', 'shared_card', 'high', 'Uses the same card as 1 other account.', 1);
    expect(mockUpsertFlag).toHaveBeenCalledWith('a', 'shared_phone', 'medium', 'Uses the same phone number as 2 other accounts.', 2);
    expect(mockUpsertFlag).toHaveBeenCalledWith('b', 'shared_card', 'high', 'Uses the same card as 1 other account.', 1);
  });

  it('never throws', async () => {
    mockQueryRaw.mockRejectedValueOnce(new Error('database down'));
    await expect(flagLinkedAccounts('a')).resolves.toBeUndefined();
  });
});

describe('linkFlagReason', () => {
  it('reads plainly', () => {
    expect(linkFlagReason('device', 3)).toBe('Uses the same phone as 3 other accounts.');
  });
});
