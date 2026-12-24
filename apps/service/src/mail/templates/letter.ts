const PAGE = '#f7f7f8';
const CARD = '#ffffff';
const INK = '#18181b';
const MUTED = '#666668';
const LINE = '#e6e6e7';
const BRAND = '#2563eb';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MAX_SUPPLIED_LENGTH = 80;
// Joiners and the emoji selector stay, since Persian, Indic scripts and emoji are written with them.
const HIDDEN = /(?!\u200c|\u200d|\ufe0f)[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** What a mail app finds a web or mail address by, wherever a name goes on after it. */
const LINKING = /[.\u3002\uff0e\uff61:@](?=\S)/gu;
const UNLINK = '\u200b';

/** A message's subject and its two bodies. */
export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

/** What a message says: a heading, paragraphs, an optional code set apart, an optional button with its link, and small print with its own link. */
export interface Letter {
  subject: string;
  heading: string;
  paragraphs: string[];
  code?: string;
  action?: Link;
  note?: string;
  /** A link after the note, as text beside it. */
  noteLink?: Link;
}

interface Link {
  label: string;
  url: string;
}

/** Text a person supplied, as one line of at most 80 characters with nothing in it that is invisible or turns the text around it. */
export function supplied(text: string): string {
  const line = text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(HIDDEN, '')
    .trim();
  return Array.from(line).slice(0, MAX_SUPPLIED_LENGTH).join('');
}

/** A {@link supplied} name for a message's body, broken where a mail app would make a link of it, so “evil.com” stays a name. */
export function suppliedName(text: string): string {
  return supplied(text).replace(LINKING, (mark) => `${mark}${UNLINK}`);
}

/** How long a code works for, in words, rounded down so it never promises more time than the code has. */
export function lifetime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes > 1) return `${minutes} minutes`;
  return minutes === 1 ? '1 minute' : 'less than a minute';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textBody(letter: Letter, footer: string): string {
  const code = letter.code ? [letter.code] : [];
  const action = letter.action ? [`${letter.action.label}: ${letter.action.url}`] : [];
  const link = letter.noteLink ? [`${letter.noteLink.label}: ${letter.noteLink.url}`] : [];
  const note = letter.note ? [letter.note, ...link] : [];
  return (
    [letter.heading, ...letter.paragraphs, ...code, ...action, ...note, `— ${footer}`].join('\n\n') + '\n'
  );
}

function htmlAction(action: Letter['action']): string {
  if (!action) return '';
  const url = escapeHtml(action.url);
  return (
    `<p style="margin:24px 0 0;"><a href="${url}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 18px;border-radius:8px;">${escapeHtml(action.label)}</a></p>` +
    `<p style="margin:16px 0 0;font-size:12px;line-height:18px;color:${MUTED};">Or open this link: <a href="${url}" style="color:${BRAND};word-break:break-all;">${url}</a></p>`
  );
}

function htmlCode(code: string | undefined): string {
  if (!code) return '';
  return `<p style="margin:16px 0 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;line-height:36px;font-weight:600;letter-spacing:6px;">${escapeHtml(code)}</p>`;
}

function htmlNoteLink(link: Letter['noteLink']): string {
  return link
    ? ` <a href="${escapeHtml(link.url)}" style="color:${BRAND};">${escapeHtml(link.label)}</a>`
    : '';
}

function htmlBody(letter: Letter, footer: string): string {
  const paragraphs = letter.paragraphs
    .map((p) => `<p style="margin:0 0 12px;font-size:14px;line-height:22px;">${escapeHtml(p)}</p>`)
    .join('');
  const note = letter.note
    ? `<p style="margin:24px 0 0;font-size:12px;line-height:18px;color:${MUTED};">${escapeHtml(letter.note)}${htmlNoteLink(letter.noteLink)}</p>`
    : '';
  return [
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">',
    `<title>${escapeHtml(letter.subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:${PAGE};">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE};"><tr><td align="center" style="padding:32px 16px;font-family:${FONT};">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:${CARD};border:1px solid ${LINE};border-radius:12px;"><tr><td style="padding:32px;color:${INK};font-family:${FONT};">`,
    `<p style="margin:0 0 24px;font-size:15px;font-weight:700;">Sarati</p>`,
    `<h1 style="margin:0 0 16px;font-size:20px;line-height:28px;font-weight:600;">${escapeHtml(letter.heading)}</h1>`,
    paragraphs,
    htmlCode(letter.code),
    htmlAction(letter.action),
    note,
    '</td></tr></table>',
    `<p style="margin:16px 0 0;font-size:12px;line-height:18px;color:${MUTED};">${escapeHtml(footer)}</p>`,
    '</td></tr></table></body></html>',
  ].join('');
}

/** `letter` as a branded message from the instance at `frontendUrl`, which its footer names; no remote image, no tracking. */
export function render(letter: Letter, frontendUrl: string): MailContent {
  const footer = `Sent by Sarati at ${new URL(frontendUrl).host}`;
  return { subject: letter.subject, text: textBody(letter, footer), html: htmlBody(letter, footer) };
}
