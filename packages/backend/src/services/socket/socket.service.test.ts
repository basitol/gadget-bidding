/**
 * Where socket events go (ROADMAP #14): per-user events through the `user:<id>` room (so the Redis
 * adapter can deliver them on any instance), order updates to this instance's admins only (every
 * instance raises them), and the Redis adapter is attached before any socket connects. Real
 * cross-instance delivery is checked by the two-instance proof (src/scripts/multi-instance-proof.ts).
 */

import http from 'http';
import type { Server } from 'socket.io';

const mockAttachRedisAdapter = jest.fn((_io: unknown) => false);

jest.mock('./socketAdapter', () => ({ attachRedisAdapter: (io: unknown) => mockAttachRedisAdapter(io) }));
jest.mock('../../config/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('../bidding/bidding.service', () => ({}));
jest.mock('../auction/auction.service', () => ({}));
jest.mock('../support/support.service', () => ({}));
jest.mock('../app/appConfig.service', () => ({ APP_VERSION_HEADER: 'x-app-version', checkAppVersion: async () => undefined }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as sockets from './socket.service';

describe('socket.service emits', () => {
  it('does nothing before socket.io starts (scripts and tests import the services)', () => {
    expect(() => {
      sockets.emitToUser('u1', 'notification', {});
      sockets.emitToAuction('a1', 'bid:placed', {});
      sockets.emitToAdmins('order:updated', {});
      sockets.emitToSupportThread('t1', 'support:message', {});
      sockets.emitToStore('s1', 'notification', {});
      sockets.disconnectUser('u1');
    }).not.toThrow();
  });

  describe('after initializeSocket', () => {
    let io: Server;
    let adapterAttachedTo: unknown;
    let to: jest.SpyInstance;
    const emit = jest.fn();

    beforeAll(() => {
      io = sockets.initializeSocket(http.createServer());
      // Read now: jest clears mock calls before each test (clearMocks).
      adapterAttachedTo = mockAttachRedisAdapter.mock.calls[0]?.[0];
    });
    afterAll(() => {
      io.close();
    });
    beforeEach(() => {
      emit.mockClear();
      to = jest.spyOn(io, 'to').mockReturnValue({ emit } as never);
    });
    afterEach(() => to.mockRestore());

    it('attaches the Redis adapter (when configured) as the server starts', () => {
      expect(adapterAttachedTo).toBe(io);
    });

    it('per-user events go to the user room, not to socket ids held in memory', () => {
      sockets.emitToUser('u1', 'bid:outbid', { auctionId: 'a1' });
      expect(to).toHaveBeenCalledWith('user:u1');
      expect(emit).toHaveBeenCalledWith('bid:outbid', { auctionId: 'a1' });
      expect(sockets.userRoom('u1')).toBe('user:u1');
    });

    it("the store's alerts go to its staff room, across instances", () => {
      sockets.emitToStore('s1', 'notification', { id: 'n1' });
      expect(to).toHaveBeenCalledWith('store:s1');
      expect(emit).toHaveBeenCalledWith('notification', { id: 'n1' });
      expect(sockets.storeRoom('s1')).toBe('store:s1');
    });

    it('auction and admin events go to their rooms across instances', () => {
      sockets.emitToAuction('a1', 'bid:placed', { amount: 1 });
      sockets.emitToAdmins('support:message', { id: 1 });
      expect(to.mock.calls).toEqual([['auction:a1'], ['admins']]);
    });

    it('order updates (raised by every instance) reach only this instance’s admins', () => {
      const localTo = jest.fn().mockReturnValue({ emit });
      const local = jest.spyOn(io, 'local', 'get').mockReturnValue({ to: localTo } as never);
      sockets.emitToAdmins('order:updated', { order_id: 'o1' }, { thisInstanceOnly: true });
      expect(localTo).toHaveBeenCalledWith('admins');
      expect(to).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledWith('order:updated', { order_id: 'o1' });
      local.mockRestore();
    });
  });
});
