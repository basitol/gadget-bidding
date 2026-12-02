jest.mock('../../config/prisma', () => ({ __esModule: true, default: {} }));

import { endedByLabel } from './endedBy';

const OWNER = 'owner-id';
const STAFF = 'staff-id';
const OTHER = 'other-staff-id';
const names = new Map([
  [OWNER, 'Adaeze Okafor'],
  [STAFF, 'Ngozi Eze'],
  [OTHER, 'Tunde Bakare'],
]);
const ended = (endedBy: string | null, over: Partial<{ status: string; endReason: string | null }> = {}) => ({
  status: 'cancelled',
  endReason: 'sold_elsewhere',
  endedBy,
  ...over,
});

describe('endedByLabel', () => {
  it('the person who ended it sees "you"', () => {
    expect(endedByLabel(ended(OWNER), OWNER, OWNER, names)).toBe('Ended by you');
    expect(endedByLabel(ended(STAFF), STAFF, OWNER, names)).toBe('Ended by you');
  });

  it('staff see who else at the store ended it, the owner included', () => {
    expect(endedByLabel(ended(OTHER), STAFF, OWNER, names)).toBe('Ended by Tunde');
    expect(endedByLabel(ended(OWNER), STAFF, OWNER, names)).toBe('Ended by Adaeze');
  });

  it('the owner sees which staff member ended it', () => {
    expect(endedByLabel(ended(STAFF), OWNER, OWNER, names)).toBe('Ended by Ngozi');
  });

  it('a name we no longer have', () => {
    expect(endedByLabel(ended('gone'), OWNER, OWNER, new Map())).toBe('Ended by your team');
    expect(endedByLabel(ended(OWNER), STAFF, OWNER, new Map())).toBe('Ended by the owner');
  });

  it('ended before we kept who did it', () => {
    expect(endedByLabel(ended(null), OWNER, OWNER, names)).toBe('Ended by you');
    expect(endedByLabel(ended(null), STAFF, OWNER, names)).toBe('Ended early');
  });

  it('nobody at the store ended it: ran its time, reserve not met, or our team', () => {
    expect(endedByLabel(ended(null, { status: 'ended', endReason: null }), OWNER, OWNER, names)).toBeNull();
    expect(endedByLabel(ended(null, { endReason: null }), OWNER, OWNER, names)).toBeNull();
  });
});
