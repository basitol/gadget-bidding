/** Disputes desk: which tab a case is in, its chip, and when a decision is due. */
import { caseChip, caseTab, decisionDueAt, sellerReplyBy } from './caseDesk.logic';

const H = 3_600_000;
const opened = new Date('2026-12-01T10:00:00Z');
const base = {
  status: 'open',
  createdAt: opened,
  sellerRepliedAt: null as Date | null,
  sellerAcceptedAt: null as Date | null,
  outcome: null as string | null,
  secondReviewRequestedAt: null as Date | null,
  sellerSecondReviewRequestedAt: null as Date | null,
  returnStatus: null as string | null,
};
const at = (hours: number) => new Date(opened.getTime() + hours * H);

describe('caseTab', () => {
  it('waits on the seller for their 48 hours, unless they reply or accept', () => {
    expect(caseTab(base, at(1))).toBe('waiting');
    expect(caseTab(base, at(47.9))).toBe('waiting');
    expect(caseTab(base, at(48))).toBe('open');
    expect(caseTab({ ...base, sellerRepliedAt: at(5) }, at(6))).toBe('open');
    expect(caseTab({ ...base, sellerAcceptedAt: at(5), status: 'investigating' }, at(6))).toBe('open');
  });

  it('investigating counts as in review; resolved and closed are done', () => {
    expect(caseTab({ ...base, status: 'investigating' }, at(2))).toBe('waiting');
    expect(caseTab({ ...base, status: 'resolved' }, at(2))).toBe('resolved');
    expect(caseTab({ ...base, status: 'closed' }, at(2))).toBe('resolved');
  });

  it('due times: seller reply and our decision are both 48 hours after the report', () => {
    expect(sellerReplyBy(opened).toISOString()).toBe('2026-12-03T10:00:00.000Z');
    expect(decisionDueAt(opened).toISOString()).toBe('2026-12-03T10:00:00.000Z');
  });
});

describe('caseChip', () => {
  it('says what the case is waiting for', () => {
    expect(caseChip(base, at(1))).toEqual({ label: 'Waiting on seller', tone: 'warn' });
    expect(caseChip({ ...base, sellerRepliedAt: at(2) }, at(3))).toEqual({ label: 'Open', tone: 'danger' });
    expect(caseChip({ ...base, status: 'investigating', outcome: 'refund', sellerRepliedAt: at(2), sellerSecondReviewRequestedAt: at(30) }, at(31)).label).toBe(
      'Seller asked again'
    );
    expect(caseChip({ ...base, status: 'investigating', outcome: 'not_upheld', sellerRepliedAt: at(2), secondReviewRequestedAt: at(30) }, at(31)).label).toBe(
      'Buyer asked again'
    );
  });

  it('says how a decided case ended', () => {
    expect(caseChip({ ...base, status: 'resolved', outcome: 'refund' }, at(60)).label).toBe('Refund decided');
    expect(caseChip({ ...base, status: 'resolved', outcome: 'refund', returnStatus: 'refunded' }, at(60)).label).toBe('Refunded');
    expect(caseChip({ ...base, status: 'resolved', outcome: 'not_upheld' }, at(60)).label).toBe('Released to seller');
    expect(caseChip({ ...base, status: 'closed' }, at(60)).label).toBe('Closed');
  });
});
