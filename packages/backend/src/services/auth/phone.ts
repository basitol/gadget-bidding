import config from '../../config';

/**
 * Which phone numbers we take and text (SMS pumping: texts to premium foreign numbers cost us).
 *
 *   Nigerian mobiles, +234 then 70x/80x/81x/90x/91x and 8 digits. 0803…, 803… and 234803… are read
 *     as +234803….
 *   +999… test numbers (an unassigned country code: no text can reach anyone), outside production
 *     only. QA and seed accounts use them. They're never texted.
 *
 * Everything else is refused where a number is typed, and sendSMS refuses it again.
 */

export const NIGERIAN_MOBILE = /^\+234[789][01]\d{8}$/;
export const TEST_PHONE = /^\+999\d{6,12}$/;

export const PHONE_HELP = 'Enter a Nigerian mobile number, like 0803 000 0000.';

/** Test numbers are taken everywhere but production. */
export const testPhonesAllowed = () => config.appEnv !== 'production';

/** "0803 000 0000" / "+234 803…" / "234803…" / "803…" → "+234803…"; "+999…" stays. Null when it's neither. */
export const acceptablePhone = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (trimmed.startsWith('+') && !digits.startsWith('234')) {
    const other = `+${digits}`;
    return TEST_PHONE.test(other) && testPhonesAllowed() ? other : null;
  }
  const phone = digits.startsWith('234') ? `+${digits}` : digits.startsWith('0') ? `+234${digits.slice(1)}` : `+234${digits}`;
  return NIGERIAN_MOBILE.test(phone) ? phone : null;
};

/** We only ever text Nigerian mobiles. */
export const mayText = (e164: string) => NIGERIAN_MOBILE.test(e164);
