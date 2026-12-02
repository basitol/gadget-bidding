import prisma from '../../config/prisma';

/**
 * "Ended by you" / "Ended by Ngozi" on a listing someone at the store ended early (My listings ›
 * Didn't sell, Relist). The owner and every staff member see who it was, from auctions.ended_by.
 */

type Ended = { status: string | null; endReason: string | null; endedBy: string | null };

/** "Ngozi Eze" → "Ngozi" */
const firstName = (full: string | null | undefined) => (full ?? '').trim().split(/\s+/)[0] || null;

/**
 * Who ended it, for the person looking (`viewerId`: the owner, or the staff member), or null when
 * nobody at the store ended it (it ran its time, didn't meet the reserve, or our team stopped it).
 * Listings ended before we kept who did it: the owner sees "Ended by you" as before; staff can't
 * be told who, so it's "Ended early".
 */
export const endedByLabel = (
  a: Ended,
  viewerId: string,
  ownerId: string,
  names: ReadonlyMap<string, string>
): string | null => {
  if (a.endedBy) {
    if (a.endedBy === viewerId) return 'Ended by you';
    const name = firstName(names.get(a.endedBy));
    return name ? `Ended by ${name}` : a.endedBy === ownerId ? 'Ended by the owner' : 'Ended by your team';
  }
  if (a.status !== 'cancelled' || !a.endReason) return null;
  return viewerId === ownerId ? 'Ended by you' : 'Ended early';
};

/** Full names of whoever ended these listings (owner or staff accounts). */
export const enderNames = async (auctions: { endedBy: string | null }[]): Promise<Map<string, string>> => {
  const ids = [...new Set(auctions.map(a => a.endedBy).filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return new Map(users.map(u => [u.id, u.fullName]));
};
