// Only the pure hash is tested here; claim/replay against Postgres is in the payment E2E harness.
jest.mock('../../config/prisma', () => ({ __esModule: true, default: {} }));

import { IDEMPOTENCY_TTL_MS, requestHash } from './idempotency.service';

describe('requestHash: when a retried money request counts as "the same"', () => {
  const path = '/api/v1/wallet/fund';

  it('is a SHA-256 hex digest', () => {
    expect(requestHash('POST', path, { amount: 5000 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores key order, at every level (the app may serialise in any order)', () => {
    const a = { amount: 5000, email: 'a@example.com', meta: { source: 'app', card: { last4: '4081', brand: 'visa' } } };
    const b = { meta: { card: { brand: 'visa', last4: '4081' }, source: 'app' }, email: 'a@example.com', amount: 5000 };
    expect(requestHash('POST', path, a)).toBe(requestHash('POST', path, b));
  });

  it('ignores key order inside arrays of objects, but not the order of the array', () => {
    expect(requestHash('POST', path, { items: [{ a: 1, b: 2 }] })).toBe(requestHash('POST', path, { items: [{ b: 2, a: 1 }] }));
    expect(requestHash('POST', path, { items: [1, 2] })).not.toBe(requestHash('POST', path, { items: [2, 1] }));
  });

  it('treats the method case-insensitively', () => {
    expect(requestHash('post', path, { amount: 5000 })).toBe(requestHash('POST', path, { amount: 5000 }));
  });

  it('differs by method', () => {
    expect(requestHash('PUT', path, { amount: 5000 })).not.toBe(requestHash('POST', path, { amount: 5000 }));
  });

  it('differs by path, including the ids in it (same key on another order is a different request)', () => {
    const body = { card_id: 'c1' };
    expect(requestHash('POST', '/api/v1/me/orders/1/pay-with-card', body)).not.toBe(
      requestHash('POST', '/api/v1/me/orders/2/pay-with-card', body)
    );
    expect(requestHash('POST', '/api/v1/wallet/fund', body)).not.toBe(requestHash('POST', '/api/v1/wallet/withdraw', body));
  });

  it('differs by any body value, including its type', () => {
    const base = requestHash('POST', path, { amount: 5000 });
    expect(requestHash('POST', path, { amount: 6000 })).not.toBe(base);
    expect(requestHash('POST', path, { amount: '5000' })).not.toBe(base);
    expect(requestHash('POST', path, { amount: 5000, note: 'x' })).not.toBe(base);
  });

  it('treats a missing body as an empty one', () => {
    const empty = requestHash('POST', path, {});
    expect(requestHash('POST', path, undefined)).toBe(empty);
    expect(requestHash('POST', path, null)).toBe(empty);
  });

  it('cannot be fooled by moving text between the path and the body', () => {
    expect(requestHash('POST', '/a', { b: 1 })).not.toBe(requestHash('POST', '/a\n{"b":1}', {}));
  });
});

describe('idempotency key lifetime', () => {
  it('is 24 hours', () => {
    expect(IDEMPOTENCY_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });
});
