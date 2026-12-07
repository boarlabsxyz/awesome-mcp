// src/website/contactForm.ts
//
// The "Ask a question" form on the public pages. A question is validated,
// mailed to the team with the asker's address as Reply-To, and then dropped:
// no table, no file, no log line with its content. That is deliberate — the
// site tells visitors we don't keep their data, and a contact form is the
// last place that promise should leak.
import type { MailMessage } from './mailer.js';
import { escapeHtml } from './authEmails.js';
import { isValidEmail, normalizeEmail } from '../auth/password.js';

export const CONTACT_LIMITS = {
  MESSAGE_MIN_CHARS: 5,
  MESSAGE_MAX_CHARS: 4000,
  NAME_MAX_CHARS: 100,
  PAGE_MAX_CHARS: 200,
  /** Questions per client address per rate-limit window (15 minutes). */
  PER_IP: 5,
  /** Questions across everyone per window — the ceiling a rotating sender cannot route around. */
  GLOBAL: 200,
} as const;

/** The same answer for a real question and a trapped bot, so the trap is invisible. */
export const CONTACT_ACCEPTED = {
  message: "Thanks, your question is on its way. We'll reply by email.",
} as const;

export interface ContactQuestion {
  email: string;
  name: string;
  message: string;
  /** The page the form was sent from, as a path — context for whoever answers. */
  page: string;
}

export type ContactParseResult =
  | { ok: true; question: ContactQuestion; spam: boolean }
  | { ok: false; error: string };

/** Count user-perceived characters, so an emoji is one, not two. */
function charCount(value: string): number {
  return Array.from(value).length;
}

/**
 * Validate a form body. `spam` is true when the hidden `website` field was
 * filled in: people never see that field, form-filling bots usually do.
 */
export function parseContactRequest(body: unknown): ContactParseResult {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const email = normalizeEmail(String(raw.email ?? ''));
  const name = String(raw.name ?? '').trim();
  const message = String(raw.message ?? '').trim();
  const pageRaw = String(raw.page ?? '').trim();
  const spam = String(raw.website ?? '').trim() !== '';

  if (!isValidEmail(email)) {
    return { ok: false, error: 'Enter a valid email address, so we can reply.' };
  }
  if (charCount(message) < CONTACT_LIMITS.MESSAGE_MIN_CHARS) {
    return { ok: false, error: 'Write your question first.' };
  }
  if (charCount(message) > CONTACT_LIMITS.MESSAGE_MAX_CHARS) {
    return { ok: false, error: `Keep the question under ${CONTACT_LIMITS.MESSAGE_MAX_CHARS} characters.` };
  }
  if (charCount(name) > CONTACT_LIMITS.NAME_MAX_CHARS) {
    return { ok: false, error: `Keep the name under ${CONTACT_LIMITS.NAME_MAX_CHARS} characters.` };
  }
  // Only a same-site path is kept; anything else is noise or an attempt to
  // smuggle a link into the team's inbox.
  const page = /^\/[^\s]*$/.test(pageRaw) && charCount(pageRaw) <= CONTACT_LIMITS.PAGE_MAX_CHARS ? pageRaw : '';

  return { ok: true, question: { email, name, message, page }, spam };
}

/**
 * Origins allowed to post the form from another site (CORS), from
 * `CONTACT_FORM_ORIGINS` (comma-separated). Unset means our own landing,
 * https://awesome-mcp.xyz, which is hosted apart from the app and posts to
 * app.awesome-mcp.xyz. Set it to an empty value to allow none.
 */
export function contactFormOrigins(): Set<string> {
  const raw = process.env.CONTACT_FORM_ORIGINS ?? 'https://awesome-mcp.xyz';
  return new Set(raw.split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean));
}

/** Where questions go: `CONTACT_EMAIL`, or null when it isn't set. */
export function contactRecipient(): string | null {
  const to = (process.env.CONTACT_EMAIL ?? '').trim();
  return to === '' ? null : to;
}

/** The mail the team receives. Reply-To is the asker, so "Reply" just works. */
export function contactEmail(to: string, q: ContactQuestion): MailMessage {
  const from = q.name ? `${q.name} <${q.email}>` : q.email;
  const subject = `Question from ${q.name || q.email}`.replace(/[\r\n]+/g, ' ').slice(0, 150);
  const pageLine = q.page ? `Sent from: ${q.page}\n` : '';

  const text =
    `${q.message}\n\n` +
    `---\n` +
    `From: ${from}\n` +
    pageLine +
    `Reply to this mail to answer. The question is not stored anywhere else.\n`;

  const html =
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;' +
    'font-size:15px;line-height:1.6;color:#1a1a1a;max-width:620px">' +
    `<p style="white-space:pre-wrap;margin:0 0 20px">${escapeHtml(q.message)}</p>` +
    '<p style="color:#666;font-size:13px;margin:0">' +
    `From: ${escapeHtml(from)}<br>` +
    (q.page ? `Sent from: ${escapeHtml(q.page)}<br>` : '') +
    'Reply to this mail to answer. The question is not stored anywhere else.</p>' +
    '</div>';

  return { to, subject, text, html, replyTo: q.email };
}
