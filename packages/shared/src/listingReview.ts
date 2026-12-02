/**
 * Listing review (admin): what our team ticks before a listing goes live, and the reasons it can
 * send a listing back. The codes are stored in gadgets.change_reasons and listing_reviews.reasons;
 * the seller reads `seller` (joined into gadgets.rejection_reason by changeRequestText).
 */

export type ChangeReason = {
  key: string;
  /** The chip our team picks. */
  label: string;
  /** What the seller reads (one sentence, says what to do). */
  seller: string;
};

export const CHANGE_REASONS: ChangeReason[] = [
  { key: 'retake_photos', label: 'Retake photos', seller: 'Retake the photos in good light so the whole item is clear.' },
  { key: 'own_photos', label: 'Use your own photos', seller: 'Use photos you took of this item, not pictures from the internet.' },
  { key: 'power_on_photo', label: 'Add power-on photo', seller: 'Add a photo of it switched on.' },
  { key: 'serial_unreadable', label: 'Serial number not readable', seller: 'Add a clear photo of the IMEI or serial number.' },
  { key: 'battery_info', label: 'Battery screenshot', seller: 'Add a screenshot of the battery health or charge cycles.' },
  { key: 'fix_grade', label: 'Fix the grade', seller: 'Pick the grade that matches the photos.' },
  { key: 'whats_in_box', label: 'Say what’s in the box', seller: 'Say what comes with it (box, charger, cable).' },
  { key: 'fix_description', label: 'Fix the description', seller: 'Fix the description so it matches the item.' },
  { key: 'price_wrong', label: 'Starting price looks wrong', seller: 'Check the starting price. It looks far from what similar items sold for.' },
];

export const changeReasonByKey = (key: string) => CHANGE_REASONS.find(r => r.key === key);

/** Only known codes, each once, in the list's order. */
export const cleanChangeReasons = (keys: unknown): string[] => {
  if (!Array.isArray(keys)) return [];
  const wanted = new Set(keys.filter((k): k is string => typeof k === 'string'));
  return CHANGE_REASONS.filter(r => wanted.has(r.key)).map(r => r.key);
};

/** The text the seller reads: each reason, then the reviewer's own note. */
export const changeRequestText = (keys: string[], note?: string | null): string => {
  const lines = cleanChangeReasons(keys).map(k => changeReasonByKey(k)!.seller);
  const extra = (note ?? '').trim().replace(/\s+/g, ' ');
  if (extra) lines.push(/[.!?]$/.test(extra) ? extra : `${extra}.`);
  return lines.join(' ');
};

/** Reviewer checklist on the listing review page: every box ticked before "Approve & go live". */
export const REVIEW_CHECKLIST: { key: string; label: string }[] = [
  { key: 'photos_real', label: 'Photos are real and match the item' },
  { key: 'grade_matches', label: 'Grade matches what the photos show' },
  { key: 'identifier_clean', label: 'IMEI / serial is clean' },
  { key: 'description_accurate', label: 'Description is accurate and complete' },
  { key: 'prices_sensible', label: 'Starting bid and reserve look sensible' },
];

export const cleanChecklist = (keys: unknown): string[] => {
  if (!Array.isArray(keys)) return [];
  const wanted = new Set(keys.filter((k): k is string => typeof k === 'string'));
  return REVIEW_CHECKLIST.filter(c => wanted.has(c.key)).map(c => c.key);
};
