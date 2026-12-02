import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ADMIN_AREAS, accessFor, type AccessLevel, type AdminArea, type AdminPermissions } from '@gadget-bidding/shared';
import { reauthApi, teamApi, twoStepApi, type ReauthStep, type RoleChip as RoleChipData, type RoleTint, type TeamRole } from '@/api';
import { redOutline, secondary } from '@/components/SellerApplicationPanel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { TINTS } from '@/lib/nav';
import { cn } from '@/lib/utils';
import { dayMonth, errorText } from '@/pages/people/shared';

/* ---------------- Formats ---------------- */

const TZ = 'Africa/Lagos';
const lagosDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ });

/** "Now", "5 min ago", "1 hour ago", "Yesterday", "Nov 24". */
export const lastSeen = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return 'Not yet';
  const d = new Date(iso);
  const min = Math.floor((now - d.getTime()) / 60_000);
  if (min < 2) return 'Now';
  if (min < 60) return `${min} min ago`;
  if (lagosDay(d) === lagosDay(new Date(now))) {
    const h = Math.floor(min / 60);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  if (lagosDay(d) === lagosDay(new Date(now - 86_400_000))) return 'Yesterday';
  return dayMonth(iso);
};

/** "Today, 7:12 am", "Nov 24, 5:40 pm" */
export const seenAt = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (now - d.getTime() < 2 * 60_000) return 'Now';
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ }).toLowerCase();
  if (lagosDay(d) === lagosDay(new Date(now))) return `Today, ${time}`;
  if (lagosDay(d) === lagosDay(new Date(now - 86_400_000))) return `Yesterday, ${time}`;
  return `${dayMonth(iso)}, ${time}`;
};

/** "Jan 14, 2026" */
export const fullDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: TZ }) : '—';

/* ---------------- Chips ---------------- */

const chipCls = 'inline-flex h-[30px] items-center rounded-[9px] px-2.5 text-[13px] font-medium whitespace-nowrap';

/** The person's role in its colour: "Support". */
export function RoleChip({ role }: { role: Pick<RoleChipData, 'name' | 'tint'> | null }) {
  if (!role) return <span className={cn(chipCls, 'bg-fill text-slate')}>No role</span>;
  const t = TINTS[role.tint as RoleTint] ?? TINTS.blue;
  return (
    <span className={chipCls} style={{ backgroundColor: t.bg, color: t.fg }}>
      {role.name}
    </span>
  );
}

/** 2-step: "On" (green) or "Not set up" (amber, since money pages stay closed). */
export function TwoStepChip({ on, long }: { on: boolean; long?: boolean }) {
  return on ? (
    <span className={cn(chipCls, 'bg-[#EEF9F2] text-[#2E9E5E]')}>{long ? '2-step on' : 'On'}</span>
  ) : (
    <span className={cn(chipCls, 'bg-[#FFF6EE] text-[#DB7A2E]')}>{long ? '2-step off' : 'Not set up'}</span>
  );
}

const LEVEL_CHIP: Record<AccessLevel, { text: string; cls: string }> = {
  manage: { text: 'Manage', cls: 'bg-blue-tint text-blue-press' },
  view: { text: 'View', cls: 'bg-fill text-ink' },
  none: { text: 'No access', cls: 'bg-[#FDF0F2] text-[#D9536A]' },
};

export function LevelChip({ level }: { level: AccessLevel }) {
  const l = LEVEL_CHIP[level];
  return <span className={cn(chipCls, l.cls)}>{l.text}</span>;
}

/** A dot in the role's colour (role cards). */
export function RoleDot({ tint }: { tint: string }) {
  const t = TINTS[tint as RoleTint] ?? TINTS.blue;
  return <span aria-hidden className="size-2 shrink-0 rounded-[3px]" style={{ backgroundColor: t.solid }} />;
}

/* ---------------- Role picker ---------------- */

/** Pick one role: cards with the role's colour, name and what it does. */
export function RolePicker({
  legend,
  roles,
  value,
  onChange,
  disabled,
  className,
}: {
  legend: string;
  roles: TeamRole[];
  value: string | null;
  onChange: (id: string) => void;
  /** Roles you can't pick (Super admin, when you aren't one), with why. */
  disabled?: (role: TeamRole) => string | null;
  className?: string;
}) {
  const ids = useId();
  return (
    <fieldset>
      <legend className="mb-2 text-[14px] font-medium text-ink">{legend}</legend>
      <div className={cn('grid gap-2 sm:grid-cols-2', className)}>
        {roles.map(r => {
          const on = value === r.id;
          const why = disabled?.(r) ?? null;
          return (
            <label
              key={r.id}
              title={why ?? undefined}
              className={cn(
                'flex min-w-0 flex-col rounded-[12px] border px-3.5 py-3 transition-colors duration-150 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue-brand',
                why ? 'cursor-not-allowed border-line bg-fill/60 opacity-60' : 'cursor-pointer',
                on ? 'border-blue-brand bg-blue-tint' : !why && 'border-line bg-white hover:bg-fill'
              )}
            >
              <input
                type="radio"
                name={`${ids}-role`}
                value={r.id}
                checked={on}
                disabled={!!why}
                onChange={() => onChange(r.id)}
                className="sr-only"
              />
              <span className="flex items-center gap-2 text-[14px] font-medium text-ink">
                <RoleDot tint={r.tint} />
                {r.name}
              </span>
              <span className="mt-0.5 text-[13px] leading-snug text-slate">{why ?? r.description}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/* ---------------- What a role can do ---------------- */

/** "What they can do": areas with access first, then the ones without on one line. */
export function PermissionList({ role }: { role: Pick<TeamRole, 'is_super' | 'permissions'> }) {
  const rows = ADMIN_AREAS.map(a => ({ ...a, level: accessFor(role, a.key) }));
  const open = rows.filter(r => r.level !== 'none').sort((a, b) => (a.level === b.level ? 0 : a.level === 'manage' ? -1 : 1));
  const closed = rows.filter(r => r.level === 'none');
  return (
    <ul>
      {open.map(r => (
        <li key={r.key} className="flex items-center gap-3 border-b border-line px-6 py-3 last:border-0">
          <span className="min-w-0 flex-1 text-[14px] text-ink">{r.label}</span>
          <LevelChip level={r.level} />
        </li>
      ))}
      {closed.length ? (
        <li className="flex items-center gap-3 px-6 py-3">
          <span className="min-w-0 flex-1 text-[14px] text-ink">{closed.map(c => c.label).join(', ')}</span>
          <LevelChip level="none" />
        </li>
      ) : null}
    </ul>
  );
}

/** One area's level: No access · View · Manage. */
export function LevelSwitch({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: AccessLevel;
  onChange: (level: AccessLevel) => void;
  disabled?: boolean;
}) {
  const ids = useId();
  const options: { key: AccessLevel; text: string }[] = [
    { key: 'none', text: 'No access' },
    { key: 'view', text: 'View' },
    { key: 'manage', text: 'Manage' },
  ];
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 rounded-[12px] border border-line bg-fill p-0.5">
      {options.map(o => {
        const on = value === o.key;
        return (
          <label
            key={o.key}
            className={cn(
              'flex h-8 items-center rounded-[10px] px-3 text-[13px] font-medium transition-colors duration-150 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue-brand',
              disabled ? 'cursor-not-allowed' : 'cursor-pointer',
              on
                ? o.key === 'manage'
                  ? 'bg-blue-brand text-white'
                  : o.key === 'view'
                    ? 'gb-elev bg-white text-blue-press'
                    : 'gb-elev bg-white text-ink'
                : 'text-slate hover:text-ink'
            )}
          >
            <input
              type="radio"
              name={`${ids}-level`}
              value={o.key}
              checked={on}
              disabled={disabled}
              onChange={() => onChange(o.key)}
              className="sr-only"
            />
            {o.text}
          </label>
        );
      })}
    </div>
  );
}

export const permissionsEqual = (a: AdminPermissions, b: AdminPermissions) =>
  ADMIN_AREAS.every(x => (a[x.key] ?? 'none') === (b[x.key] ?? 'none'));

export const setLevel = (p: AdminPermissions, area: AdminArea, level: AccessLevel): AdminPermissions => {
  const next = { ...p };
  if (level === 'none') delete next[area];
  else next[area] = level;
  return next;
};

/* ---------------- Dialogs ---------------- */

/**
 * Confirm something risky (design guide › Feedback): red-tint head with the question, what happens,
 * an optional reason for the audit log, Cancel + the red action.
 */
export function RiskDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel = 'Cancel',
  busyLabel,
  reason,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  busyLabel: string;
  /** Ask for a reason (at least 10 characters) that they see and the audit log keeps. */
  reason?: { label: string; placeholder: string };
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const ids = useId();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (open) {
      setText('');
      setError('');
      setTouched(false);
    }
  }, [open]);
  const short = reason && text.trim().length < 10;
  const go = async () => {
    if (short) {
      setTouched(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onConfirm(text.trim());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={o => !o && !busy && onCancel()}>
      <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-md">
        <div className="bg-[#FDF0F2] px-6 pb-5 pt-6 pr-12">
          <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">{title}</DialogTitle>
          <DialogDescription asChild>
            <div className="mt-2 text-[14px] leading-5 text-ink">{body}</div>
          </DialogDescription>
        </div>
        {reason ? (
          <div className="px-6 pt-5">
            <Label htmlFor={`${ids}-reason`} className="text-[14px] font-medium text-ink">
              {reason.label}
            </Label>
            <Textarea
              id={`${ids}-reason`}
              value={text}
              maxLength={300}
              onChange={e => setText(e.target.value)}
              onBlur={() => setTouched(true)}
              placeholder={reason.placeholder}
              aria-invalid={touched && !!short}
              aria-describedby={touched && short ? `${ids}-reason-error` : undefined}
              className="mt-2 min-h-[88px] rounded-[12px] border-line text-[14px] placeholder:text-faint"
            />
            {touched && short ? (
              <p id={`${ids}-reason-error`} className="mt-1.5 text-[13px] text-[#D9536A]">
                Give a reason of at least 10 characters.
              </p>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="px-6 pt-4 text-[13px] text-[#D9536A]">
            {error}
          </p>
        ) : null}
        <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-white px-6 pb-6 pt-5">
          <Button variant="outline" className={secondary} disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant="outline" className={redOutline} disabled={busy} onClick={go}>
            {busy ? busyLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "JBSW Y3DP EHPK 3PXP" — easier to type into an app. */
const groupKey = (secret: string) => secret.replace(/(.{4})/g, '$1 ').trim();

/** The otpauth:// link as a QR image (qrcode is loaded only when a set-up opens). */
function QrImage({ value }: { value: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setSrc(null);
    setFailed(false);
    import('qrcode')
      .then(QR =>
        QR.toDataURL(value, { margin: 1, width: 320, errorCorrectionLevel: 'M', color: { dark: '#1C1F2A', light: '#FFFFFF' } })
      )
      .then(url => live && setSrc(url))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [value]);
  if (failed) return null;
  return (
    <span className="grid size-[148px] shrink-0 place-items-center overflow-hidden rounded-[12px] border border-line bg-white p-1.5">
      {src ? (
        <img src={src} alt="QR code to scan with your authenticator app" className="size-full" />
      ) : (
        <span aria-busy aria-label="Making the QR code" className="size-full animate-pulse rounded-[8px] bg-fill" />
      )}
    </span>
  );
}

/**
 * Scan the QR code with the authenticator app; or type the key; or, on a phone, open the link.
 * Used by My account (set up, move to a new phone) and the invite page.
 */
export function SetupKey({ setup }: { setup: { secret: string; otpauth_uri: string } }) {
  const link = 'rounded text-[13px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand';
  return (
    <div className="flex flex-col gap-4 rounded-[12px] bg-fill p-3 sm:flex-row sm:items-center">
      <QrImage value={setup.otpauth_uri} />
      <div className="min-w-0">
        <p className="text-[13px] text-slate">Can’t scan it? Type this key</p>
        <p className="mt-1 font-mono text-[15px] tracking-[0.06em] text-ink [word-break:normal]">{groupKey(setup.secret)}</p>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          <button
            type="button"
            className={link}
            onClick={() => navigator.clipboard?.writeText(setup.secret).then(() => toast.success('Key copied'))}
          >
            Copy key
          </button>
          <a href={setup.otpauth_uri} className={link}>
            Open in authenticator app
          </a>
        </div>
      </div>
    </div>
  );
}

/**
 * Set up an authenticator app (first time, or "Move to a new phone"): add the key to the app, then
 * type the code it shows. The old app keeps working until the new one is confirmed.
 */
export function AuthenticatorDialog({
  open,
  moving,
  reauthToken,
  onClose,
  onDone,
}: {
  open: boolean;
  /** "Move to a new phone" rather than first set-up. */
  moving?: boolean;
  /** From "Confirm it's you" (useConfirmItsYou), asked for before this opens. */
  reauthToken: string | null;
  onClose: () => void;
  /** First set-up: the first backup codes, made with the confirm, to show once. */
  onDone: (backupCodes?: string[]) => void;
}) {
  const ids = useId();
  const [setup, setSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !reauthToken) return;
    let live = true;
    setSetup(null);
    setLoadError('');
    setCode('');
    setError('');
    twoStepApi
      .setupApp(reauthToken)
      .then(r => live && setSetup(r.data))
      .catch(e => live && setLoadError(errorText(e)));
    return () => {
      live = false;
    };
  }, [open, reauthToken]);

  const confirm = async () => {
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Enter the 6-digit code from the app.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const r = await twoStepApi.confirmApp(code.trim(), !moving);
      toast.success(moving ? 'Your new phone is set up' : '2-step sign-in is on', {
        description: moving ? 'The old phone’s codes stop working.' : 'We’ll ask for a code from the app when you sign in.',
      });
      onDone(r.data?.backup_codes);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && !busy && onClose()}>
      <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-md">
        <div className="border-b border-line px-6 pb-5 pt-6 pr-12">
          <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">
            {moving ? 'Move 2-step sign-in to a new phone' : 'Set up an authenticator app'}
          </DialogTitle>
          <DialogDescription className="mt-1.5 text-[14px] text-slate">
            Use Google Authenticator, Microsoft Authenticator or 1Password on your phone.
          </DialogDescription>
        </div>
        <div className="flex flex-col gap-4 px-6 py-5">
          <ol className="flex flex-col gap-1 text-[14px] text-ink">
            <li>1. In the app, tap + to add an account.</li>
            <li>2. Scan this QR code with it.</li>
          </ol>
          {setup ? (
            <SetupKey setup={setup} />
          ) : loadError ? (
            <p role="alert" className="text-[13px] text-[#D9536A]">
              {loadError}
            </p>
          ) : (
            <div aria-busy aria-label="Making your key" className="h-[172px] animate-pulse rounded-[12px] bg-fill" />
          )}
          <div>
            <Label htmlFor={`${ids}-code`} className="text-[14px] font-medium text-ink">
              3. Enter the 6-digit code the app shows
            </Label>
            <Input
              id={`${ids}-code`}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={e => {
                setCode(e.target.value.replace(/\D/g, ''));
                setError('');
              }}
              onKeyDown={e => e.key === 'Enter' && confirm()}
              aria-invalid={!!error}
              aria-describedby={error ? `${ids}-code-error` : undefined}
              className="mt-2 h-11 rounded-[12px] border-line text-[18px] tracking-[0.3em] tabular-nums"
            />
            {error ? (
              <p id={`${ids}-code-error`} className="mt-1.5 text-[13px] text-[#D9536A]">
                {error}
              </p>
            ) : null}
          </div>
        </div>
        <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-white px-6 pb-6 pt-0">
          <Button variant="outline" className={secondary} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            className="h-10 rounded-[10px] px-4 text-[14px] focus-visible:outline-2 focus-visible:outline-blue-brand"
            disabled={busy || !setup || code.length !== 6}
            onClick={confirm}
          >
            {busy ? 'Checking…' : moving ? 'Use this phone' : 'Turn on 2-step sign-in'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Backup codes, shown once with Copy and Download: the first set (made with the authenticator
 * confirm), or a new set made here with a "Confirm it's you" token asked for before this opens.
 */
export function BackupCodesDialog({
  open,
  onClose,
  onMade,
  codes: madeCodes,
  reauthToken,
}: {
  open: boolean;
  onClose: () => void;
  onMade: () => void;
  /** Already made (first set-up): just show them. */
  codes?: string[] | null;
  /** Make a new set with this token. */
  reauthToken?: string | null;
}) {
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const make = async (token: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await teamApi.newBackupCodes(token);
      setCodes(res.data.codes);
      onMade();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setError('');
    setCodes(madeCodes?.length ? madeCodes : null);
    if (!madeCodes?.length && reauthToken) make(reauthToken);
    // Once per opening.
  }, [open]);

  const text = codes?.join('\n') ?? '';
  const download = () => {
    const blob = new Blob([`Gadgets Bidding backup codes\nEach works once.\n\n${text}\n`], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gadgets-bidding-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && !busy && onClose()}>
      <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-md">
        <div className="border-b border-line px-6 pb-5 pt-6 pr-12">
          <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">
            {codes ? 'Save your backup codes' : 'Make new backup codes'}
          </DialogTitle>
          <DialogDescription className="mt-1.5 text-[14px] text-slate">
            {codes
              ? 'Use one to sign in if you don’t have your phone. Each works once. We won’t show them again.'
              : 'Your old codes stop working as soon as the new ones are made.'}
          </DialogDescription>
        </div>
        <div className="px-6 py-5">
          {codes ? (
            <ul className="grid grid-cols-2 gap-2 rounded-[12px] bg-fill p-4 font-mono text-[15px] tabular-nums text-ink">
              {codes.map(c => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          ) : !error ? (
            <div aria-busy aria-label="Making your codes" className="h-[132px] animate-pulse rounded-[12px] bg-fill" />
          ) : null}
          {error ? (
            <p role="alert" className="mt-2 text-[13px] text-[#D9536A]">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-white px-6 pb-6 pt-0">
          {codes ? (
            <>
              <Button
                variant="outline"
                className={secondary}
                onClick={() => navigator.clipboard?.writeText(text).then(() => toast.success('Codes copied'))}
              >
                Copy codes
              </Button>
              <Button variant="outline" className={secondary} onClick={download}>
                Download as text
              </Button>
              <Button className="h-10 rounded-[10px] px-4 text-[14px]" onClick={onClose}>
                I’ve saved them
              </Button>
            </>
          ) : (
            <Button variant="outline" className={secondary} disabled={busy} onClick={onClose}>
              Cancel
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Challenge = Extract<ReauthStep, { code_required: true }>;

const challengeCopy = (c: Challenge) =>
  c.method === 'totp'
    ? 'Enter the 6-digit code from your authenticator app, or a backup code.'
    : c.method === 'sms'
      ? `We texted a 6-digit code to ${c.phone_hint ?? 'your phone'}.`
      : `We emailed a 6-digit code to ${c.email_hint ?? 'your email'}. It works for 10 minutes.`;

/**
 * "Confirm it's you" before a sensitive change (2-step set-up or move, backup codes, resetting a
 * member's 2-step): the password, then the 2-step code when it's on. Same dialog, fields and buttons
 * as the backup codes dialog.
 */
function ConfirmItsYouDialog({
  purpose,
  onDone,
}: {
  /** "to make new backup codes"; null while closed. */
  purpose: string | null;
  onDone: (token: string | null, expiresIn?: number) => void;
}) {
  const ids = useId();
  const open = purpose !== null;
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setChallenge(null);
    setCode('');
    setError('');
  }, [open]);

  const send = async (body: { password: string } | { reauth_id: string; code: string }) => {
    setBusy(true);
    setError('');
    try {
      const r = (await reauthApi.step(body)).data;
      if (r.code_required) {
        setChallenge(r);
        setCode('');
      } else {
        onDone(r.reauth_token, r.expires_in);
      }
    } catch (e) {
      setError(errorText(e));
      if (challenge) setCode('');
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (busy) return;
    if (!challenge) {
      if (password) send({ password });
    } else if (code.trim()) {
      send({ reauth_id: challenge.reauth_id, code: code.trim() });
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => !o && !busy && onDone(null)}>
      <DialogContent className="gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-md">
        <div className="border-b border-line px-6 pb-5 pt-6 pr-12">
          <DialogTitle className="text-[19px] font-medium leading-snug tracking-[-0.01em] text-ink">Confirm it’s you</DialogTitle>
          <DialogDescription className="mt-1.5 text-[14px] text-slate">
            {challenge ? challengeCopy(challenge) : `Enter your password ${purpose ?? ''}.`}
          </DialogDescription>
        </div>
        <form
          className="px-6 py-5"
          onSubmit={e => {
            e.preventDefault();
            submit();
          }}
        >
          {challenge ? (
            <>
              <Label htmlFor={`${ids}-code`} className="text-[14px] font-medium text-ink">
                Code
              </Label>
              <Input
                id={`${ids}-code`}
                autoComplete="one-time-code"
                autoFocus
                maxLength={12}
                value={code}
                onChange={e => {
                  setCode(e.target.value);
                  setError('');
                }}
                aria-invalid={!!error}
                aria-describedby={error ? `${ids}-error` : undefined}
                className="mt-2 h-11 rounded-[12px] border-line text-[18px] tracking-[0.3em] tabular-nums"
              />
            </>
          ) : (
            <>
              <Label htmlFor={`${ids}-password`} className="text-[14px] font-medium text-ink">
                Your password
              </Label>
              <Input
                id={`${ids}-password`}
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={e => {
                  setPassword(e.target.value);
                  setError('');
                }}
                aria-invalid={!!error}
                aria-describedby={error ? `${ids}-error` : undefined}
                className="mt-2 h-11 rounded-[12px] border-line"
              />
            </>
          )}
          {error ? (
            <p id={`${ids}-error`} role="alert" className="mt-1.5 text-[13px] text-[#D9536A]">
              {error}
            </p>
          ) : null}
          {challenge ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => (challenge.method === 'totp' ? (setChallenge(null), setError('')) : send({ password }))}
              className="mt-3 rounded text-[13px] font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
            >
              {challenge.method === 'totp' ? 'Start again' : 'Send a new code'}
            </button>
          ) : null}
        </form>
        <DialogFooter className="mx-0 mb-0 rounded-none border-0 bg-white px-6 pb-6 pt-0">
          <Button variant="outline" className={secondary} disabled={busy} onClick={() => onDone(null)}>
            Cancel
          </Button>
          <Button
            className="h-10 rounded-[10px] px-4 text-[14px] focus-visible:outline-2 focus-visible:outline-blue-brand"
            disabled={busy || (challenge ? !code.trim() : !password)}
            onClick={submit}
          >
            {busy ? 'Checking…' : challenge ? 'Confirm' : 'Continue'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * const { confirm, dialog } = useConfirmItsYou();
 * const token = await confirm('to make new backup codes'); // null when they cancel
 * The token works for a few minutes on this session; it's reused within that time.
 */
export function useConfirmItsYou() {
  const [purpose, setPurpose] = useState<string | null>(null);
  const resolver = useRef<((token: string | null) => void) | null>(null);
  const last = useRef<{ token: string; until: number } | null>(null);

  const confirm = useCallback((why: string): Promise<string | null> => {
    if (last.current && last.current.until > Date.now()) return Promise.resolve(last.current.token);
    return new Promise(resolve => {
      resolver.current = resolve;
      setPurpose(why);
    });
  }, []);

  const done = useCallback((token: string | null, expiresIn?: number) => {
    if (token && expiresIn) last.current = { token, until: Date.now() + Math.max(0, expiresIn - 30) * 1000 };
    resolver.current?.(token);
    resolver.current = null;
    setPurpose(null);
  }, []);

  return { confirm, dialog: <ConfirmItsYouDialog purpose={purpose} onDone={done} /> };
}

/** Password rules as ticks: "12+ characters · A number · Both match". */
export function PasswordHints({ password, again }: { password: string; again?: string }) {
  const hints: [string, boolean][] = [
    ['12+ characters', password.length >= 12],
    ['A number', /\d/.test(password)],
    ...(again !== undefined ? ([['Both match', !!password && password === again]] as [string, boolean][]) : []),
  ];
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Password needs">
      {hints.map(([text, ok]) => (
        <li
          key={text}
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] transition-colors duration-150',
            ok ? 'bg-[#EEF9F2] text-[#2E9E5E]' : 'bg-fill text-slate'
          )}
        >
          <span aria-hidden>{ok ? '✓' : '·'}</span>
          {text}
          <span className="sr-only">{ok ? ' (done)' : ' (needed)'}</span>
        </li>
      ))}
    </ul>
  );
}

