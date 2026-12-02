/**
 * Listing review checks (admin): only checks we run are reported, the queue line picks the worst
 * one, and "Seller says vs. our checks" never claims a check that didn't happen. Also the shared
 * change-request reasons and checklist helpers the review endpoints use.
 */
import {
  CHANGE_REASONS,
  REVIEW_CHECKLIST,
  changeRequestText,
  cleanChangeReasons,
  cleanChecklist,
  photoSlotsFor,
  profileByKey,
} from '@gadget-bidding/shared';
import { automaticChecks, compareRows, priceCheck, topCheck, type ChecksInput } from './listingChecks';

const iphone = profileByKey('iphone_new')!;
const allPhotos = Object.fromEntries(photoSlotsFor(iphone, false).map(s => [s.key, `/uploads/${s.key}.jpg`]));

const base = (over: Partial<ChecksInput> = {}): ChecksInput => ({
  profile: iphone,
  specs: { profile: 'iphone_new', storage: '256 GB', colour: 'Black', battery_health: 96, photos: allPhotos, identifier_masked: '35•••••••••1234' },
  model: 'iPhone 15 Pro',
  condition: 'like_new',
  hasIdentifier: true,
  duplicate: false,
  lookupAvailable: false,
  startingPrice: 300_000,
  priceRange: { low: 280_000, high: 350_000, count: 4 },
  ...over,
});

const byKey = (input: ChecksInput) => Object.fromEntries(automaticChecks(input).map(c => [c.key, c]));

describe('priceCheck', () => {
  it('compares the starting bid with recent sales', () => {
    expect(priceCheck(300_000, { low: 280_000, high: 350_000, count: 3 })).toEqual({ tone: 'ok', result: 'Normal' });
    expect(priceCheck(200_000, { low: 280_000, high: 350_000, count: 3 })).toEqual({ tone: 'look', result: 'Below recent sales' });
    expect(priceCheck(400_000, { low: 280_000, high: 350_000, count: 3 })).toEqual({ tone: 'look', result: 'Above recent sales' });
  });
  it('says when there is nothing to compare with, and skips listings without a price', () => {
    expect(priceCheck(300_000, null)).toEqual({ tone: 'not_run', result: 'Not enough sales to compare' });
    expect(priceCheck(null, null)).toBeNull();
  });
});

describe('automaticChecks', () => {
  it('passes a clean listing', () => {
    const c = byKey(base());
    expect(c.identifier).toMatchObject({ tone: 'ok', result: 'None found', label: 'Same IMEI elsewhere' });
    expect(c.photos).toMatchObject({ tone: 'ok' });
    expect(c.price).toMatchObject({ tone: 'ok', result: 'Normal' });
  });

  it('flags the same IMEI on another listing or a recent sale', () => {
    expect(byKey(base({ duplicate: true })).identifier).toMatchObject({ tone: 'problem', result: 'Found' });
  });

  it('flags a missing required photo by name', () => {
    const { battery: _b, ...rest } = allPhotos;
    const c = byKey(base({ specs: { ...base().specs, photos: rest } }));
    expect(c.photos.tone).toBe('problem');
    expect(c.photos.note).toBe('Missing photo: Battery health screen');
  });

  it('asks for a damage close-up only when damage was reported', () => {
    expect(byKey(base({ specs: { ...base().specs, damage: ['dents'] } })).photos.note).toBe('Missing photo: Close-up of damage');
  });

  it('reports the serial lookup as not run when it is off or unused, and never as passed', () => {
    expect(byKey(base()).serial_lookup).toMatchObject({ tone: 'not_run', result: 'Lookup is off' });
    expect(byKey(base({ lookupAvailable: true })).serial_lookup).toMatchObject({ tone: 'not_run', result: 'Not used' });
    expect(
      byKey(base({ lookupAvailable: true, specs: { ...base().specs, from_serial: ['storage', 'colour'] } })).serial_lookup
    ).toMatchObject({ tone: 'ok', result: 'Filled storage, colour' });
  });

  it('runs no profile checks on an older listing (no device profile)', () => {
    const c = automaticChecks(base({ profile: undefined, specs: {} }));
    expect(c.map(x => x.key)).toEqual(['price']);
  });

  it('a missing optional serial is not a failure', () => {
    const audio = profileByKey('audio')!;
    const c = byKey(base({ profile: audio, specs: { profile: 'audio', photos: {} }, hasIdentifier: false }));
    expect(c.identifier).toMatchObject({ tone: 'not_run', result: 'Not given', label: 'Same serial elsewhere' });
  });
});

describe('topCheck', () => {
  it('picks a problem first, then something to look at, and counts the rest', () => {
    const checks = automaticChecks(base({ duplicate: true, startingPrice: 100_000 }));
    expect(topCheck(checks)).toEqual({ tone: 'problem', text: 'IMEI on another listing or a recent sale · 1 more' });
    expect(topCheck(automaticChecks(base({ startingPrice: 100_000 })))).toEqual({
      tone: 'look',
      text: 'Starting bid below recent sales',
    });
  });

  it('only says "all passed" when every check ran', () => {
    expect(topCheck(automaticChecks(base())).text).toBe('No problems found'); // serial lookup is off
    const allRan = automaticChecks(base({ lookupAvailable: true, specs: { ...base().specs, from_serial: ['storage'] } }));
    expect(topCheck(allRan)).toEqual({ tone: 'ok', text: 'All automatic checks passed' });
  });

  it('says when nothing ran', () => {
    expect(topCheck([])).toEqual({ tone: 'not_run', text: 'No automatic checks ran' });
  });
});

describe('compareRows', () => {
  const rows = (input: ChecksInput) => Object.fromEntries(compareRows(input).map(r => [r.key, r]));

  it('marks typed details as not checked automatically, and lookup-filled ones as from the lookup', () => {
    const r = rows(base({ specs: { ...base().specs, from_serial: ['storage'] } }));
    expect(r.model).toMatchObject({ seller: 'iPhone 15 Pro', ours: 'Not checked automatically', tone: 'look' });
    expect(r.storage).toMatchObject({ seller: '256 GB', ours: 'Filled from the serial lookup', tone: 'ok' });
    expect(r.colour.tone).toBe('look');
    expect(r.grade).toMatchObject({ seller: 'Like new', ours: 'Compare with the photos', tone: 'look' });
  });

  it('checks the battery screenshot is there', () => {
    expect(rows(base()).battery_health).toMatchObject({ seller: '96%', ours: 'Screenshot provided', tone: 'ok' });
    const { battery: _b, ...rest } = allPhotos;
    expect(rows(base({ specs: { ...base().specs, photos: rest } })).battery_health).toMatchObject({
      ours: 'No screenshot',
      tone: 'look',
    });
  });

  it('shows the masked IMEI and never claims a blacklist check', () => {
    const r = rows(base());
    expect(r.identifier).toMatchObject({ label: 'IMEI status', seller: '35•••••••••1234 (hidden)', tone: 'ok' });
    expect(r.identifier.ours).toBe('Not on another listing or recent sale');
    expect(JSON.stringify(compareRows(base()))).not.toMatch(/blacklist|stolen|blocked/i);
    expect(rows(base({ duplicate: true })).identifier).toMatchObject({ tone: 'problem' });
  });

  it('puts the starting bid next to recent sales', () => {
    expect(rows(base({ startingPrice: 200_000 })).starting_price).toMatchObject({
      seller: '₦200,000',
      ours: 'Below recent sales (₦280,000–₦350,000)',
      tone: 'look',
    });
    expect(rows(base({ priceRange: null })).starting_price).toMatchObject({ ours: 'Not enough sales to compare', tone: 'look' });
  });
});

describe('change reasons and checklist (shared)', () => {
  it('keeps known reasons once, in list order', () => {
    expect(cleanChangeReasons(['fix_grade', 'retake_photos', 'nope', 'fix_grade', 3])).toEqual(['retake_photos', 'fix_grade']);
    expect(cleanChangeReasons('retake_photos')).toEqual([]);
  });

  it('writes what the seller reads: the reasons, then the note', () => {
    expect(changeRequestText(['fix_grade', 'retake_photos'], '  The screen has a crack  ')).toBe(
      'Retake the photos in good light so the whole item is clear. Pick the grade that matches the photos. The screen has a crack.'
    );
    expect(changeRequestText([], 'Add the charger?')).toBe('Add the charger?');
  });

  it('every reason has a seller sentence', () => {
    for (const r of CHANGE_REASONS) expect(r.seller).toMatch(/[.]$/);
  });

  it('keeps known checklist items only', () => {
    expect(cleanChecklist(['prices_sensible', 'photos_real', 'x'])).toEqual(['photos_real', 'prices_sensible']);
    expect(REVIEW_CHECKLIST).toHaveLength(5);
  });
});
