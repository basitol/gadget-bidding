/**
 * One look for every email (docs/DESIGN_GUIDE.md › Emails, and the owner's email board):
 * grey page, white card, wordmark + small label, a tinted icon tile with one 3D icon, one heading,
 * short body, product mini-card, key/value box, tinted note, one button, grey footer.
 *
 * Email clients: tables and inline styles only, no glass, no web fonts required (Satoshi first in
 * the stack, system fonts after). Every block renders twice: HTML and plain text.
 */
import { links } from './links';

/* ---------------- Tokens (DESIGN_GUIDE › Colour, Type, Corners) ---------------- */

export const C = {
  blue: '#4F7BFF',
  blue600: '#3E6AF0',
  blue50: '#F1F5FF',
  ink: '#1C1F2A',
  slate: '#5C6273',
  muted: '#7C8293',
  line: '#EDEFF4',
  fill: '#F5F6F9',
  canvas: '#F6F7FA',
  white: '#FFFFFF',
  red: '#D9536A',
} as const;

/** Status tints: always a light tint with dark text. */
export const TONES = {
  green: { tint: '#EEF9F2', text: '#2E9E5E' },
  amber: { tint: '#FFF6EE', text: '#DB7A2E' },
  red: { tint: '#FDF0F2', text: '#D9536A' },
  blue: { tint: '#F1F5FF', text: '#3E6AF0' },
  violet: { tint: '#F5F2FF', text: '#7C68E8' },
  grey: { tint: '#F5F6F9', text: '#5C6273' },
} as const;
export type Tone = keyof typeof TONES;

const FONT = "Satoshi,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const NUM = 'font-variant-numeric:tabular-nums;';

/* ---------------- Text helpers ---------------- */

export const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
  );

/**
 * Light markup for copy: `**words**` → medium weight. Everything else is escaped, so values
 * dropped into a template can't inject HTML.
 */
export const rich = (text: string): { html: string; text: string } => ({
  html: escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong style="font-weight:500;">$1</strong>'),
  text: text.replace(/\*\*(.+?)\*\*/g, '$1'),
});

/** ₦ with commas, no kobo: ₦1,284,800. Negative: −₦75,200. */
export const naira = (amount: number | string | null | undefined): string => {
  const n = Math.round(Number(amount) || 0);
  const body = Math.abs(n).toLocaleString('en-NG');
  return n < 0 ? `−₦${body}` : `₦${body}`;
};

/** "1 bid" / "24 bids" */
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-NG')} ${n === 1 ? one : many}`;

/* ---------------- Dates (Lagos is fixed UTC+1, no DST) ---------------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LAGOS_MS = 60 * 60 * 1000;

const lagos = (d: Date) => new Date(d.getTime() + LAGOS_MS);
const dayKey = (d: Date) => Math.floor(lagos(d).getTime() / 86_400_000);

/** "9:12 pm" */
export const lagosTime = (date: Date): string => {
  const l = lagos(date);
  const h = l.getUTCHours();
  const m = l.getUTCMinutes();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

/** "2:00–4:00 pm" (one am/pm when both ends share it), "11:00 am–1:00 pm" otherwise. */
export const timeRange = (start: Date, end: Date): string => {
  const a = lagosTime(start);
  const b = lagosTime(end);
  return a.slice(-2) === b.slice(-2) ? `${a.slice(0, -3)}–${b}` : `${a}–${b}`;
};

/** "Nov 26, 2026" */
export const lagosDay = (date: Date): string => {
  const l = lagos(date);
  return `${MONTHS[l.getUTCMonth()]} ${l.getUTCDate()}, ${l.getUTCFullYear()}`;
};

/** "Nov 26, 2026 · 2:14 pm" */
export const lagosDateTime = (date: Date): string => `${lagosDay(date)} · ${lagosTime(date)}`;

/** "Today · 9:12 pm", "Tomorrow · 9:12 pm", "Yesterday · …", else "Sun, Nov 30 · 9:00 pm" (with the year when it isn't this year). */
export const when = (date: Date, now: Date = new Date()): string => {
  const diff = dayKey(date) - dayKey(now);
  if (diff === 0) return `Today · ${lagosTime(date)}`;
  if (diff === 1) return `Tomorrow · ${lagosTime(date)}`;
  if (diff === -1) return `Yesterday · ${lagosTime(date)}`;
  const l = lagos(date);
  const sameYear = l.getUTCFullYear() === lagos(now).getUTCFullYear();
  return sameYear
    ? `${DAYS[l.getUTCDay()]}, ${MONTHS[l.getUTCMonth()]} ${l.getUTCDate()} · ${lagosTime(date)}`
    : lagosDateTime(date);
};

/** Inside a sentence: "today at 9:12 pm", "tomorrow at 9:12 pm", "Sun, Nov 30 at 9:00 pm". */
export const whenInline = (date: Date, now: Date = new Date()): string =>
  when(date, now)
    .replace(/^(Today|Tomorrow|Yesterday)/, w => w.toLowerCase())
    .replace(' · ', ' at ');

/** "24 minutes", "about 3 hours", "2 days" from now until `date`. */
export const timeLeft = (date: Date, now: Date = new Date()): string => {
  const mins = Math.max(1, Math.round((date.getTime() - now.getTime()) / 60_000));
  if (mins < 60) return plural(mins, 'minute');
  const hours = Math.round(mins / 60);
  if (hours < 48) return plural(hours, 'hour');
  return plural(Math.round(hours / 24), 'day');
};

/* ---------------- Blocks ---------------- */

/** One piece of the body, rendered for HTML and plain text. `gap` is the space after it. */
export interface Block {
  html: string;
  text: string;
  gap?: number;
}

const block = (html: string, text: string, gap = 20): Block => ({ html, text, gap });

/** Body paragraph (Body: 16px, Ink). `**x**` = medium weight. */
export const p = (copy: string, gap = 20): Block => {
  const r = rich(copy);
  return block(
    `<p style="margin:0;font-family:${FONT};font-size:16px;line-height:24px;color:${C.ink};">${r.html}</p>`,
    r.text,
    gap
  );
};

/** Small print under a button or table (Caption: 13px, Slate). */
export const small = (copy: string, gap = 20): Block => {
  const r = rich(copy);
  return block(
    `<p style="margin:0;font-family:${FONT};font-size:13px;line-height:20px;color:${C.slate};">${r.html}</p>`,
    r.text,
    gap
  );
};

/** The 6-digit code, in a Blue 50 well: "482 913". */
export const codeBox = (code: string): Block => {
  const spaced = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
  return block(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${C.blue50};border:1px solid #DCE5FF;border-radius:12px;padding:16px 24px;font-family:${FONT};font-size:32px;line-height:40px;font-weight:500;letter-spacing:6px;color:${C.ink};${NUM}">${escapeHtml(spaced)}</td></tr></table>`,
    `Your code: ${code}`
  );
};

export interface ProductCard {
  title: string;
  /** One grey line: "Grade A · ends in 24 minutes". */
  line?: string | null;
  /** Listing photo (Cloudinary only; anything else is left out). */
  imageUrl?: string | null;
}

/** Cloudinary thumbnail at 2× for a 56px tile; other hosts (local /uploads) aren't reachable from an inbox. */
export const thumbnail = (url?: string | null): string | null => {
  if (!url || !/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(url)) return null;
  return url.replace('/image/upload/', '/image/upload/f_jpg,q_auto,c_fill,w_112,h_112/');
};

/** Product mini-card: thumbnail, title, one grey line. */
export const product = (c: ProductCard): Block => {
  const img = thumbnail(c.imageUrl);
  const thumb = img
    ? `<td width="64" valign="middle" style="width:64px;padding:12px 0 12px 12px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="56" height="56" style="width:56px;height:56px;background:${C.blue50};border-radius:10px;overflow:hidden;"><img src="${escapeHtml(img)}" width="56" height="56" alt="${escapeHtml(c.title)}" style="display:block;width:56px;height:56px;border:0;border-radius:10px;"></td></tr></table></td>`
    : '';
  const line = c.line
    ? `<div style="font-family:${FONT};font-size:13px;line-height:20px;color:${C.slate};margin-top:2px;">${escapeHtml(c.line)}</div>`
    : '';
  return block(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.line};border-radius:12px;border-collapse:separate;"><tr>${thumb}<td valign="middle" style="padding:16px;"><div style="font-family:${FONT};font-size:16px;line-height:24px;font-weight:500;color:${C.ink};">${escapeHtml(c.title)}</div>${line}</td></tr></table>`,
    [c.title, c.line].filter(Boolean).join('\n'),
    16
  );
};

export type Row = [label: string, value: string, opts?: { strike?: boolean; strong?: boolean }];

/** Key/value box with hairline dividers. Values are plain text (escaped). */
export const table = (rows: (Row | null | false | undefined)[]): Block => {
  const list = rows.filter(Boolean) as Row[];
  const html = list
    .map(([label, value, o], i) => {
      const top = i === 0 ? '' : `border-top:1px solid ${C.line};`;
      const valueStyle = o?.strike
        ? `color:${C.muted};text-decoration:line-through;font-weight:400;`
        : `color:${C.ink};font-weight:500;`;
      return `<tr><td style="${top}padding:12px 16px;font-family:${FONT};font-size:14px;line-height:20px;color:${C.slate};">${escapeHtml(label)}</td><td align="right" style="${top}padding:12px 16px;font-family:${FONT};font-size:${o?.strong ? 16 : 14}px;line-height:20px;text-align:right;${valueStyle}${NUM}">${escapeHtml(value)}</td></tr>`;
    })
    .join('');
  return block(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.line};border-radius:12px;border-collapse:separate;">${html}</table>`,
    list.map(([l, v, o]) => `${l}: ${v}${o?.strike ? ' (was)' : ''}`).join('\n'),
    16
  );
};

/** Tinted note (amber = act, green = good news, red = problem, grey = info/privacy). Text stays Ink for contrast. */
export const note = (copy: string | string[], tone: Tone = 'grey'): Block => {
  if (Array.isArray(copy)) {
    const lines = copy.map((c, i) => rich(copy.length > 1 ? `${i + 1}. ${c}` : c));
    return block(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${TONES[tone].tint};border-radius:12px;padding:14px 16px;font-family:${FONT};font-size:14px;line-height:21px;color:${C.ink};">${lines
        .map(l => l.html)
        .join('<br>')}</td></tr></table>`,
      lines.map(l => l.text).join('\n')
    );
  }
  const r = rich(copy);
  return block(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${TONES[tone].tint};border-radius:12px;padding:14px 16px;font-family:${FONT};font-size:14px;line-height:21px;color:${C.ink};">${r.html}</td></tr></table>`,
    r.text
  );
};

/** Bulleted list (short lines). */
export const bullets = (items: string[]): Block => {
  const rows = items
    .map(item => {
      const r = rich(item);
      return `<tr><td width="20" valign="top" style="width:20px;font-family:${FONT};font-size:16px;line-height:24px;color:${C.slate};">•</td><td style="padding:0 0 6px;font-family:${FONT};font-size:15px;line-height:22px;color:${C.ink};">${r.html}</td></tr>`;
    })
    .join('');
  return block(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0">${rows}</table>`,
    items.map(i => `- ${rich(i).text}`).join('\n')
  );
};

export interface StatusRow {
  title: string;
  line: string;
  status: string;
  tone: Tone;
}

/** A short list with a status chip on each row (daily summary). */
export const statusList = (rows: StatusRow[]): Block => {
  const html = rows
    .map((r, i) => {
      const top = i === 0 ? '' : `border-top:1px solid ${C.line};`;
      const t = TONES[r.tone];
      return `<tr><td style="${top}padding:12px 16px;"><div style="font-family:${FONT};font-size:15px;line-height:22px;font-weight:500;color:${C.ink};">${escapeHtml(r.title)}</div><div style="font-family:${FONT};font-size:13px;line-height:20px;color:${C.slate};${NUM}">${escapeHtml(r.line)}</div></td><td align="right" valign="middle" style="${top}padding:12px 16px;"><span style="display:inline-block;background:${t.tint};color:${t.text};border-radius:8px;padding:4px 10px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:500;white-space:nowrap;">${escapeHtml(r.status)}</span></td></tr>`;
    })
    .join('');
  return block(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.line};border-radius:12px;border-collapse:separate;">${html}</table>`,
    rows.map(r => `${r.title} (${r.status}): ${r.line}`).join('\n'),
    16
  );
};

export interface Button {
  label: string;
  href: string;
  /** Red outline: only for things that stop or report something ("This wasn't me", "Report a problem"). */
  danger?: boolean;
}

const buttonCell = (b: Button) =>
  b.danger
    ? `<td style="border:1px solid ${C.red};border-radius:12px;background:${C.white};"><a href="${escapeHtml(b.href)}" style="display:inline-block;padding:13px 23px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:500;color:${C.red};text-decoration:none;border-radius:12px;">${escapeHtml(b.label)}</a></td>`
    : `<td style="border-radius:12px;background:${C.blue};"><a href="${escapeHtml(b.href)}" style="display:inline-block;padding:14px 24px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:500;color:${C.white};text-decoration:none;border-radius:12px;">${escapeHtml(b.label)}</a></td>`;

/** One button, or a primary + its red-outline alternative side by side. */
export const buttons = (...list: Button[]): Block =>
  block(
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${list
      .map((b, i) => (i === 0 ? buttonCell(b) : `<td width="12" style="width:12px;"></td>${buttonCell(b)}`))
      .join('')}</tr></table>`,
    list.map(b => `${b.label}: ${b.href}`).join('\n')
  );

export const button = (label: string, href: string, danger = false): Block => buttons({ label, href, danger });

/* ---------------- Icon tile ---------------- */

/** 3D icons served by the landing site (packages/web/public/img). */
export type IconName =
  | 'gavel'
  | 'bell'
  | 'box'
  | 'phonecheck'
  | 'shield'
  | 'tag'
  | 'truck'
  | 'wallet'
  | 'idcard'
  | 'store'
  | 'camera'
  | 'autobid';

const ICON_256 = new Set<IconName>(['gavel', 'bell', 'box', 'phonecheck', 'shield', 'tag', 'truck', 'wallet']);

export const iconUrl = (name: IconName) =>
  `${links.assets}/img/${ICON_256.has(name) ? 'icons-256' : 'icons'}/${name}.png`;

const iconTile = (name: IconName, tone: Tone) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="56" height="56" align="center" valign="middle" style="width:56px;height:56px;background:${TONES[tone].tint};border-radius:12px;"><img src="${iconUrl(name)}" width="40" height="40" alt="" style="display:block;width:40px;height:40px;border:0;"></td></tr></table>`;

/* ---------------- Footer ---------------- */

/**
 * Why they got it. `account` = sent whatever the switches say; `alerts` = follows a Notification
 * settings switch; `bids` = an auction they bid on (with "Unsubscribe from bid alerts");
 * `team` = admin team.
 */
export type FooterKind =
  | { kind: 'account' }
  | { kind: 'alerts'; what?: string }
  | { kind: 'bids'; line?: string; unsubscribeUrl: string | null }
  | { kind: 'team' };

export const ADDRESS_LINE =
  "Gadgets Bidding · 14 Ola-Ayeni Street, Computer Village, Ikeja, Lagos · We'll never ask for your password or card PIN by email.";

const footerParts = (f: FooterKind) => {
  const why =
    f.kind === 'account'
      ? "You're getting this because it's about your account or an order. These emails can't be turned off."
      : f.kind === 'alerts'
        ? `You're getting this because ${f.what ? `${f.what} emails are` : 'email alerts are'} on. You can change them in Notification settings.`
        : f.kind === 'bids'
          ? f.line ?? "You're getting this because you bid on this auction."
          : "You're getting this because you're on the Gadgets Bidding admin team. Staff emails can't be turned off.";
  const linkList: [string, string][] =
    f.kind === 'team'
      ? [
          ['Help centre', links.help],
          ['Your account', links.admin('/settings/account')],
        ]
      : [
          ['Help centre', links.help],
          ['Notification settings', links.app('')],
        ];
  if (f.kind === 'bids' && f.unsubscribeUrl) linkList.push(['Unsubscribe from bid alerts', f.unsubscribeUrl]);
  return { why, linkList };
};

/* ---------------- The page ---------------- */

export interface EmailSpec {
  subject: string;
  /** Inbox preview line. */
  preheader: string;
  /** Top-right label: "Account", "Bid alert", "Order GB-…", "Receipt", "Case D-118", "Security"… */
  label: string;
  icon?: { name: IconName; tone: Tone };
  heading: string;
  body: (Block | null | false | undefined)[];
  footer: FooterKind;
}

export interface RenderedEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  /** For List-Unsubscribe on bid alerts. */
  unsubscribeUrl?: string;
}

/**
 * The wordmark on its own white rounded tile (10px either side, 6px above and below, built into the
 * PNG). Dark-mode mail apps (Gmail, Outlook) darken the card but never touch images, so a logo on a
 * transparent background turned dark-on-dark; on the light card the tile is invisible. The header's
 * left padding is 10px less so the letters still line up with the body text.
 */
const LOGO_IMG = `<img src="${links.assets}/email/logo-on-white@2x.png" width="150" height="40" alt="Gadgets Bidding" style="display:block;width:150px;height:40px;border:0;font-family:${FONT};font-size:17px;font-weight:500;color:${C.ink};">`;

/** Keeps the body text out of the inbox preview after the preheader. */
const PREHEADER_PAD = '&#8199;&#847; '.repeat(40);

export const renderEmail = (spec: EmailSpec): RenderedEmail => {
  const blocks = spec.body.filter(Boolean) as Block[];
  const last = blocks.length - 1;
  const bodyRows = blocks
    .map((b, i) => `<tr><td style="padding:0 0 ${i === last ? 0 : b.gap ?? 20}px;">${b.html}</td></tr>`)
    .join('');
  const { why, linkList } = footerParts(spec.footer);
  const linkHtml = linkList
    .map(([label, href]) => `<a href="${escapeHtml(href)}" style="color:${C.blue600};text-decoration:underline;">${escapeHtml(label)}</a>`)
    .join(' · ');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(spec.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${C.canvas};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${C.canvas};">${escapeHtml(spec.preheader)}${PREHEADER_PAD}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.canvas};">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${C.white};border:1px solid ${C.line};border-radius:18px;border-collapse:separate;">
<tr><td style="padding:14px 32px 14px 22px;border-bottom:1px solid ${C.line};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle">${LOGO_IMG}</td>
<td align="right" valign="middle" style="font-family:${FONT};font-size:13px;line-height:20px;color:${C.slate};text-align:right;">${escapeHtml(spec.label)}</td>
</tr></table>
</td></tr>
<tr><td style="padding:32px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${spec.icon ? `<tr><td style="padding:0 0 20px;">${iconTile(spec.icon.name, spec.icon.tone)}</td></tr>` : ''}
<tr><td style="padding:0 0 16px;"><h1 style="margin:0;font-family:${FONT};font-size:26px;line-height:32px;font-weight:500;letter-spacing:-0.5px;color:${C.ink};">${escapeHtml(spec.heading)}</h1></td></tr>
${bodyRows}
</table>
</td></tr>
<tr><td style="padding:24px 32px;background:${C.fill};border-radius:0 0 18px 18px;font-family:${FONT};font-size:13px;line-height:20px;color:${C.slate};">
<p style="margin:0 0 8px;">${escapeHtml(why)}</p>
<p style="margin:0 0 8px;">${linkHtml}</p>
<p style="margin:0;">${escapeHtml(ADDRESS_LINE)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    spec.heading,
    ...blocks.map(b => b.text).filter(Boolean),
    '—',
    why,
    linkList.map(([label, href]) => `${label}: ${href}`).join('\n'),
    ADDRESS_LINE,
  ].join('\n\n');

  return {
    subject: spec.subject,
    preheader: spec.preheader,
    html,
    text,
    ...(spec.footer.kind === 'bids' && spec.footer.unsubscribeUrl ? { unsubscribeUrl: spec.footer.unsubscribeUrl } : {}),
  };
};
