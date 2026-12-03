/**
 * Inspection queue tabs: which orders each tab holds and in what order (admin › Inspection queue).
 */
import { HUB_QUEUES, hubQueueOrder, hubQueueWhere, isHubQueue } from './hubDesk.logic';

describe('Inspection queue tabs', () => {
  it('knows its four tabs and nothing else', () => {
    expect(HUB_QUEUES).toEqual(['coming_in', 'at_hub', 'out', 'delivered']);
    expect(isHubQueue('at_hub')).toBe(true);
    expect(isHubQueue('everything')).toBe(false);
    expect(isHubQueue(['at_hub'])).toBe(false);
    expect(isHubQueue(undefined)).toBe(false);
  });

  it('coming in: paid, sent to us, or drop-off / rider chosen before the hub', () => {
    expect(hubQueueWhere('coming_in')).toEqual({
      paymentStatus: 'paid',
      OR: [{ fulfillmentStatus: 'sent_to_backoffice' }, { fulfillmentStatus: 'processing', hubMethod: { not: null } }],
    });
  });

  it('at the hub keeps refunded items that failed the check until they go back', () => {
    expect(hubQueueWhere('at_hub')).toEqual({
      fulfillmentStatus: 'received_by_backoffice',
      paymentStatus: { in: ['paid', 'refunded'] },
    });
  });

  it('out and delivered are paid orders at that step', () => {
    expect(hubQueueWhere('out')).toEqual({ paymentStatus: 'paid', fulfillmentStatus: 'shipped' });
    expect(hubQueueWhere('delivered')).toEqual({ paymentStatus: 'paid', fulfillmentStatus: 'delivered' });
  });

  it('work tabs put the longest wait first; delivered shows the newest first', () => {
    expect(hubQueueOrder('coming_in')).toEqual({ createdAt: 'asc' });
    expect(hubQueueOrder('at_hub')).toEqual({ createdAt: 'asc' });
    expect(hubQueueOrder('out')).toEqual({ createdAt: 'asc' });
    expect(hubQueueOrder('delivered')).toEqual({ createdAt: 'desc' });
  });
});
