/**
 * What the admin Listing review shows next to a listing: the automatic checks we really run, and
 * "Seller says vs. our checks" (each detail the seller gave, and what, if anything, we checked it
 * against). Pure: the caller loads the duplicate flag, the price range and the lookup setting.
 *
 * Only checks we run are listed. We don't match photos against stock images or other listings, and
 * we don't look the IMEI up on a blacklist, so nothing here says we did.
 */
import { CONDITION_GRADES, photoSlotsFor, type DeviceProfile } from '@gadget-bidding/shared';

/** ok: passed · look: a person should check · problem: failed · not_run: we couldn't check. */
export type CheckTone = 'ok' | 'look' | 'problem' | 'not_run';

export type ListingCheck = {
  key: 'identifier' | 'serial_lookup' | 'photos' | 'price';
  label: string;
  tone: CheckTone;
  /** Short result for the chip ("None found", "Below recent sales"). */
  result: string;
  /** One line for the queue ("IMEI on another listing or a recent sale"). */
  note: string;
};

export type CompareRow = { key: string; label: string; seller: string; ours: string; tone: CheckTone };

export type PriceRange = { low: number; high: number; count: number } | null;

export type ChecksInput = {
  profile: DeviceProfile | undefined;
  specs: Record<string, any>;
  model: string | null;
  condition: string | null;
  /** The full IMEI / serial is on file (never passed in itself). */
  hasIdentifier: boolean;
  /** Same IMEI / serial on another seller's waiting or live listing, or sold in the last 90 days. */
  duplicate: boolean;
  /** A serial lookup provider is set up (deviceLookup.service). */
  lookupAvailable: boolean;
  startingPrice: number | null;
  /** Our own paid sales of the same model in the last 180 days (listing.service priceHint). */
  priceRange: PriceRange;
};

export const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const rangeText = (r: NonNullable<PriceRange>) => `${naira(r.low)}–${naira(r.high)}`;

const idName = (p: DeviceProfile) => (p.identifier === 'imei' ? 'IMEI' : 'Serial number');
const fromSerialKeys = (specs: Record<string, any>) =>
  new Set<string>(Array.isArray(specs.from_serial) ? specs.from_serial.filter((k: unknown) => typeof k === 'string') : []);

/** Where the starting bid sits against recent sales. */
export const priceCheck = (start: number | null, range: PriceRange): { tone: CheckTone; result: string } | null => {
  if (start == null) return null;
  if (!range) return { tone: 'not_run', result: 'Not enough sales to compare' };
  if (start < range.low) return { tone: 'look', result: 'Below recent sales' };
  if (start > range.high) return { tone: 'look', result: 'Above recent sales' };
  return { tone: 'ok', result: 'Normal' };
};

export const automaticChecks = (input: ChecksInput): ListingCheck[] => {
  const { profile, specs } = input;
  const out: ListingCheck[] = [];

  if (profile && profile.identifier !== 'none') {
    const name = idName(profile);
    const short = profile.identifier === 'imei' ? 'IMEI' : 'Serial number';
    if (!input.hasIdentifier) {
      out.push({
        key: 'identifier',
        label: `Same ${name === 'IMEI' ? 'IMEI' : 'serial'} elsewhere`,
        tone: profile.identifierRequired ? 'problem' : 'not_run',
        result: 'Not given',
        note: `${short} not given`,
      });
    } else {
      out.push({
        key: 'identifier',
        label: `Same ${name === 'IMEI' ? 'IMEI' : 'serial'} elsewhere`,
        tone: input.duplicate ? 'problem' : 'ok',
        result: input.duplicate ? 'Found' : 'None found',
        note: input.duplicate ? `${short} on another listing or a recent sale` : `${short} not on another listing`,
      });
    }
  }

  if (profile && profile.specs.some(f => f.fromSerial)) {
    const filled = profile.specs.filter(f => f.fromSerial && fromSerialKeys(specs).has(f.key)).map(f => f.label.toLowerCase());
    out.push(
      !input.lookupAvailable
        ? { key: 'serial_lookup', label: 'Serial lookup', tone: 'not_run', result: 'Lookup is off', note: 'Serial lookup is off' }
        : filled.length
          ? {
              key: 'serial_lookup',
              label: 'Serial lookup',
              tone: 'ok',
              result: `Filled ${filled.join(', ')}`,
              note: 'Details filled from the serial lookup',
            }
          : { key: 'serial_lookup', label: 'Serial lookup', tone: 'not_run', result: 'Not used', note: 'Serial lookup not used' }
    );
  }

  if (profile) {
    const damage = Array.isArray(specs.damage) && specs.damage.length > 0;
    const photos: Record<string, string> = specs.photos && typeof specs.photos === 'object' ? specs.photos : {};
    const slots = photoSlotsFor(profile, damage).filter(s => s.required || s.ifDamage);
    const missing = slots.filter(s => !photos[s.key]);
    out.push(
      missing.length
        ? {
            key: 'photos',
            label: 'Required photos',
            tone: 'problem',
            result: `${missing.length} missing`,
            note: `Missing ${missing.length === 1 ? 'photo' : 'photos'}: ${missing.map(s => s.label).join(', ')}`,
          }
        : {
            key: 'photos',
            label: 'Required photos',
            tone: 'ok',
            result: `All ${slots.length} added`,
            note: 'Every required photo added',
          }
    );
  }

  const price = priceCheck(input.startingPrice, input.priceRange);
  if (price) {
    out.push({
      key: 'price',
      label: 'Price vs market',
      tone: price.tone,
      result: price.result,
      note:
        price.tone === 'not_run'
          ? 'Not enough recent sales to compare the price'
          : price.tone === 'ok'
            ? 'Starting bid within recent sales'
            : `Starting bid ${price.result.toLowerCase()}`,
    });
  }
  return out;
};

const RANK: Record<CheckTone, number> = { problem: 0, look: 1, ok: 2, not_run: 3 };

/**
 * The one line under a listing in the queue: the worst result, or "No problems found" when every check
 * that ran passed. Nothing ran: says so.
 */
export const topCheck = (checks: ListingCheck[]): { tone: CheckTone; text: string } => {
  const worst = [...checks].sort((a, b) => RANK[a.tone] - RANK[b.tone])[0];
  if (!worst || worst.tone === 'not_run') return { tone: 'not_run', text: 'No automatic checks ran' };
  if (worst.tone === 'ok') {
    const skipped = checks.filter(c => c.tone === 'not_run').length;
    return { tone: 'ok', text: skipped ? 'No problems found' : 'All automatic checks passed' };
  }
  const more = checks.filter(c => c.tone === 'problem' || c.tone === 'look').length - 1;
  return { tone: worst.tone, text: more > 0 ? `${worst.note} · ${more} more` : worst.note };
};

const show = (v: unknown) => (Array.isArray(v) ? v.join(', ') : v == null || v === '' ? 'Not given' : String(v));

/** "Seller says vs. our checks": what the seller gave, and what we compared it with. */
export const compareRows = (input: ChecksInput): CompareRow[] => {
  const { profile, specs } = input;
  const serial = fromSerialKeys(specs);
  const rows: CompareRow[] = [];
  const typed = (key: string, label: string, value: unknown) =>
    rows.push(
      serial.has(key)
        ? { key, label, seller: show(value), ours: 'Filled from the serial lookup', tone: 'ok' }
        : { key, label, seller: show(value), ours: 'Not checked automatically', tone: 'look' }
    );

  typed('model', 'Model', input.model);
  for (const f of profile?.specs ?? []) if (f.fromSerial) typed(f.key, f.label, specs[f.key]);

  const grade = CONDITION_GRADES.find(g => g.key === input.condition);
  rows.push({
    key: 'grade',
    label: 'Grade',
    seller: grade?.label ?? show(input.condition),
    ours: 'Compare with the photos',
    tone: 'look',
  });

  if (profile?.batteryHealth) {
    const photos: Record<string, string> = specs.photos && typeof specs.photos === 'object' ? specs.photos : {};
    const hasSlot = profile.photos.some(p => p.key === 'battery');
    const shot = hasSlot && !!photos.battery;
    rows.push({
      key: 'battery_health',
      label: 'Battery health',
      seller: typeof specs.battery_health === 'number' ? `${specs.battery_health}%` : 'Not given',
      ours: shot ? 'Screenshot provided' : hasSlot ? 'No screenshot' : 'Not checked automatically',
      tone: shot ? 'ok' : 'look',
    });
  }

  if (profile && profile.identifier !== 'none') {
    const masked = typeof specs.identifier_masked === 'string' && specs.identifier_masked ? specs.identifier_masked : null;
    rows.push({
      key: 'identifier',
      label: `${idName(profile)} status`,
      seller: input.hasIdentifier ? `${masked ?? 'Given'} (hidden)` : 'Not given',
      ours: !input.hasIdentifier
        ? 'Nothing to check'
        : input.duplicate
          ? 'On another listing or a recent sale'
          : 'Not on another listing or recent sale',
      tone: !input.hasIdentifier ? (profile.identifierRequired ? 'problem' : 'look') : input.duplicate ? 'problem' : 'ok',
    });
  }

  if (input.startingPrice != null) {
    const price = priceCheck(input.startingPrice, input.priceRange)!;
    const r = input.priceRange;
    rows.push({
      key: 'starting_price',
      label: 'Starting bid',
      seller: naira(input.startingPrice),
      ours: r ? `${price.result} (${rangeText(r)})` : price.result,
      tone: price.tone === 'not_run' ? 'look' : price.tone,
    });
  }
  return rows;
};
