const mockUpdatePreferences = jest.fn();
jest.mock('../../services/notification/notification.service', () => ({
  updatePreferences: (...args: unknown[]) => mockUpdatePreferences(...args),
}));

import type { Request, Response } from 'express';
import { openInApp, unsubscribe, unsubscribePage } from './emailLinks.controller';
import { unsubscribeToken } from '../../services/notification/emails/unsubscribe';

const ID = '8f0c2a52-1111-4222-8333-944455556666';

const call = async (handler: (req: Request, res: Response) => unknown, req: Partial<Request>) => {
  const out = { status: 0, body: '', headers: {} as Record<string, string> };
  const res = {
    set: (k: string, v: string) => ((out.headers[k] = v), res),
    status: (s: number) => ((out.status = s), res),
    type: () => res,
    send: (b: string) => ((out.body = b), res),
  } as unknown as Response;
  await handler({ params: {}, query: {}, ...req } as Request, res);
  return out;
};

beforeEach(() => mockUpdatePreferences.mockReset().mockResolvedValue({}));

describe('GET /open/<path>', () => {
  it('hands an auction link to the app', async () => {
    const r = await call(openInApp, { params: { 0: `auction/${ID}` } as never });
    expect(r.status).toBe(200);
    expect(r.body).toContain(`href="gadgetbid://auction/${ID}"`);
    expect(r.body).toContain(`content="0;url=gadgetbid://auction/${ID}"`);
    expect(r.body).not.toContain('<script');
    expect(r.headers['Cache-Control']).toBe('no-store');
  });

  it('anything else just opens the app', async () => {
    const r = await call(openInApp, { params: { 0: 'javascript:alert(1)' } as never });
    expect(r.body).toContain('href="gadgetbid://"');
    expect(r.body).not.toContain('javascript:');
  });

  it.each([
    `order/${ID}`,
    `case/${ID}`,
    `pay/${ID}`,
    `second-chance/${ID}`,
    `report/${ID}`,
    'listings/changes',
    'bids',
    'explore',
    'payouts',
    'payout-account',
    'listings',
    'list-gadget',
    'application',
    'documents',
    'notifications',
  ])('hands %s to the app', async path => {
    const r = await call(openInApp, { params: { 0: path } as never });
    expect(r.body).toContain(`href="gadgetbid://${path}"`);
  });

  it.each([`order/${ID}/../../x`, 'order/', `wallet/${ID}`, 'listings/live', `order/${ID}?x=1`, 'bids/extra'])(
    'refuses %s and just opens the app',
    async path => {
      const r = await call(openInApp, { params: { 0: path } as never });
      expect(r.body).toContain('href="gadgetbid://"');
    }
  );
});

describe('email buttons', () => {
  const { links } = jest.requireActual('../../services/notification/emails/links');
  it('point at the screen when there is an id, and just open the app when there is not', () => {
    expect(links.order(ID)).toMatch(new RegExp(`/open/order/${ID}$`));
    expect(links.pay(ID)).toMatch(new RegExp(`/open/pay/${ID}$`));
    expect(links.case(ID)).toMatch(new RegExp(`/open/case/${ID}$`));
    expect(links.order(null)).toMatch(/\/open$/);
    expect(links.app('nowhere')).toMatch(/\/open$/);
  });
});

describe('/email/unsubscribe', () => {
  const query = { u: ID, t: unsubscribeToken(ID) };

  it('GET asks first and changes nothing', async () => {
    const r = await call(unsubscribePage, { query });
    expect(r.status).toBe(200);
    expect(r.body).toContain('<form method="post"');
    expect(r.body).toContain('Stop bid alerts');
    expect(mockUpdatePreferences).not.toHaveBeenCalled();
  });

  it('POST turns off the three bid-alert switches for that user only', async () => {
    const r = await call(unsubscribe, { query });
    expect(r.status).toBe(200);
    expect(r.body).toContain('Bid alerts are off');
    expect(mockUpdatePreferences).toHaveBeenCalledWith(ID, { outbid: false, ending_soon: false, autobid_max: false });
  });

  it('a wrong or cut-short token does nothing', async () => {
    for (const q of [{ u: ID, t: 'nope' }, { u: ID }, { t: query.t }, { u: '8f0c2a52-1111-4222-8333-944455556667', t: query.t }]) {
      const r = await call(unsubscribe, { query: q as never });
      expect(r.status).toBe(400);
    }
    expect(mockUpdatePreferences).not.toHaveBeenCalled();
  });
});
