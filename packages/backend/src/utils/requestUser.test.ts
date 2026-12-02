/**
 * Rate limits count per signed-in account, and per network address only when signed out, so
 * strangers behind one mobile-network address (carrier NAT) don't use up each other's limits.
 */
import jwt from 'jsonwebtoken';
import type { Request } from 'express';
import config from '../config';
import { generateAccessToken } from './jwt';
import { bearerUserId, rateLimitKey } from './requestUser';

const reqWith = (authorization?: string, ip = '102.89.1.1') =>
  ({ headers: authorization ? { authorization } : {}, ip, socket: { remoteAddress: ip } }) as unknown as Request;

const token = (userId: string) =>
  generateAccessToken({ user_id: userId, phone_number: '+2348000000000', role: 'bidder' });

describe('rateLimitKey', () => {
  it('counts a signed-in person by account, whatever network they are on', () => {
    expect(rateLimitKey(reqWith(`Bearer ${token('user-a')}`, '102.89.1.1'))).toBe('user:user-a');
    expect(rateLimitKey(reqWith(`Bearer ${token('user-a')}`, '197.210.5.5'))).toBe('user:user-a');
  });

  it('gives two people on the same carrier address separate counts', () => {
    const a = rateLimitKey(reqWith(`Bearer ${token('user-a')}`, '102.89.1.1'));
    const b = rateLimitKey(reqWith(`Bearer ${token('user-b')}`, '102.89.1.1'));
    expect(a).not.toBe(b);
  });

  it('counts signed-out requests by network address', () => {
    expect(rateLimitKey(reqWith(undefined, '102.89.1.1'))).toBe('102.89.1.1');
    expect(rateLimitKey(reqWith('Basic abc', '102.89.1.1'))).toBe('102.89.1.1');
  });

  it('treats a forged or expired token as signed out (no way to pick someone else’s bucket)', () => {
    const forged = jwt.sign({ user_id: 'user-a' }, 'not-our-secret');
    expect(rateLimitKey(reqWith(`Bearer ${forged}`, '102.89.1.1'))).toBe('102.89.1.1');
    const expired = jwt.sign({ user_id: 'user-a', exp: Math.floor(Date.now() / 1000) - 60 }, config.jwt.secret);
    expect(rateLimitKey(reqWith(`Bearer ${expired}`, '102.89.1.1'))).toBe('102.89.1.1');
    expect(rateLimitKey(reqWith('Bearer not-a-token', '102.89.1.1'))).toBe('102.89.1.1');
  });

  it('falls back to the socket address when Express has no ip', () => {
    const req = { headers: {}, socket: { remoteAddress: '10.0.0.9' } } as unknown as Request;
    expect(rateLimitKey(req)).toBe('10.0.0.9');
  });
});

describe('bearerUserId', () => {
  it('verifies the token once per request', () => {
    const req = reqWith(`Bearer ${token('user-a')}`);
    const spy = jest.spyOn(jwt, 'verify');
    expect(bearerUserId(req)).toBe('user-a');
    expect(bearerUserId(req)).toBe('user-a');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
