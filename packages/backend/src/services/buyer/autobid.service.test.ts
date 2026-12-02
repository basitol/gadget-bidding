/**
 * Auto-bid resolution takes the per-auction Postgres advisory lock (ROADMAP #14), so two
 * instances never answer the same bid at once; inside one process a queue keeps runs in order.
 * The lock itself is tested in services/locks/advisoryLocks.test.ts and live in
 * src/scripts/multi-instance-proof.ts.
 */

const mockCount = jest.fn(async (_args: unknown) => 1);
const mockFindAuction = jest.fn(async (_args: unknown) => null);
const mockWithLock = jest.fn(async (_session: unknown, _key: unknown, fn: () => Promise<unknown>, _opts: unknown) => fn());

jest.mock('../../config/prisma', () => ({
  __esModule: true,
  default: {
    autoBid: { count: (args: unknown) => mockCount(args) },
    auction: { findUnique: (args: unknown) => mockFindAuction(args) },
  },
}));
jest.mock('../app/appConfig.service', () => ({
  MaintenanceError: class MaintenanceError extends Error {},
  isMaintenanceActive: async () => false,
}));
jest.mock('../locks/advisoryLocks', () => ({
  lockSession: { name: 'lock session' },
  autoBidLockKey: (id: string) => [724_101, id.length],
  withAdvisoryLock: (session: unknown, key: unknown, fn: () => Promise<unknown>, opts: unknown) =>
    mockWithLock(session, key, fn, opts),
}));
jest.mock('../bidding/bidding.service', () => ({}));
jest.mock('../auction/auction.service', () => ({}));
jest.mock('../socket/socket.service', () => ({}));
jest.mock('../notification/notification.service', () => ({}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { resolveAutoBids } from './autobid.service';

const AUCTION = '0b7c6a52-2f4e-4c1a-9a43-3d8f2d1e5a10';

describe('resolveAutoBids', () => {
  it('resolves inside the auction’s advisory lock', async () => {
    await resolveAutoBids(AUCTION);
    expect(mockWithLock).toHaveBeenCalledTimes(1);
    const [session, key, , opts] = mockWithLock.mock.calls[0];
    expect(session).toEqual({ name: 'lock session' });
    expect(key).toEqual([724_101, AUCTION.length]);
    expect(opts).toEqual({ what: `Auto-bids for ${AUCTION}` });
    // The resolution (it starts by reading the auction) ran under the lock.
    expect(mockFindAuction).toHaveBeenCalledTimes(1);
  });

  it('takes no lock when the auction has no active auto-bid', async () => {
    mockCount.mockResolvedValueOnce(0);
    await resolveAutoBids(AUCTION);
    expect(mockWithLock).not.toHaveBeenCalled();
    expect(mockFindAuction).not.toHaveBeenCalled();
  });

  it('runs one resolution per auction at a time in this process', async () => {
    const events: string[] = [];
    mockWithLock.mockImplementation(async (_s, _k, fn) => {
      events.push('lock');
      await new Promise(resolve => setTimeout(resolve, 20));
      const out = await fn();
      events.push('unlock');
      return out;
    });
    await Promise.all([resolveAutoBids(AUCTION), resolveAutoBids(AUCTION)]);
    expect(events).toEqual(['lock', 'unlock', 'lock', 'unlock']);
  });

  it('never throws (a busy lock or a failure is logged)', async () => {
    mockWithLock.mockRejectedValueOnce(new Error('another instance held the lock'));
    await expect(resolveAutoBids(AUCTION)).resolves.toBeUndefined();
  });
});
