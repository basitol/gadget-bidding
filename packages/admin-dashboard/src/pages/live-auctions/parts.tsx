import { useEffect, useState } from 'react';
import { Chip } from '@/components/SellerApplicationPanel';
import type { Tone } from '@/components/shared';
import type { AuctionPhase } from '@/lib/liveAuctionsApi';

/** The current time, ticking every `ms` (countdowns). */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/** "24m 16s", "2h 32m 16s", "3d 4h", "Ending now". */
export const timeLeft = (iso: string, now: number) => {
  const s = Math.floor((new Date(iso).getTime() - now) / 1000);
  if (s <= 0) return 'Ending now';
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
  return `${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
};

/** Under an hour left: amber, like the app's countdown. */
export const endingSoon = (iso: string, now: number) => new Date(iso).getTime() - now <= 60 * 60_000;

const PHASE: Record<AuctionPhase, { text: string; tone: Tone }> = {
  live: { text: 'Live', tone: 'info' },
  ending_soon: { text: 'Ending soon', tone: 'warn' },
  paused: { text: 'Paused', tone: 'warn' },
  scheduled: { text: 'Scheduled', tone: 'neutral' },
  ended: { text: 'Ended', tone: 'neutral' },
  cancelled: { text: 'Cancelled', tone: 'neutral' },
};

/** Status chip; an ended auction says whether it sold. */
export function PhaseChip({ phase, sold }: { phase: AuctionPhase; sold?: boolean }) {
  const p = phase === 'ended' && sold ? { text: 'Sold', tone: 'ok' as Tone } : phase === 'ended' ? { text: 'Didn’t sell', tone: 'neutral' as Tone } : PHASE[phase];
  return <Chip tone={p.tone}>{p.text}</Chip>;
}

/** Why Pause, Add 1 hour and End now are off. */
export const NEEDS_DECISION =
  'Needs a decision: changing one running auction’s clock or pausing it isn’t built yet (auction rules need the owner’s sign-off).';
