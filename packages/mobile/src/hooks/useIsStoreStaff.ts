import { useAuthStore } from '../store';

/**
 * Signed in as store staff: the seller app runs as the store, but money, 2-step, the team and
 * closing the store stay with the owner (the server refuses them with "Only the store owner…").
 */
export const useIsStoreStaff = () => useAuthStore(s => s.user?.role === 'staff');

/** Shown next to anything only the store owner can do. */
export const OWNER_ONLY = 'Only the store owner can do this';
