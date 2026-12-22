/**
 * The fixed email templates. Each is a pure function from validated values to
 * an `OutboundMessage`. The mail module treats `html` as opaque, so every
 * user-controlled value (Workspace name, display names) is HTML-escaped here
 * and collapsed to one clean line first, and defanged so a mail client does not
 * link it; the text part never contains markup.
 * Bodies are quoted-printable, so the templates stay ASCII.
 */
import { SELF_SERVICE_RESET_TTL_MINUTES, TOKEN_LINK_TTL_DAYS } from "../auth/one-time-token";
import { DISPLAY_NAME_MAX_LENGTH, WORKSPACE_NAME_MAX_LENGTH } from "../../shared/validation";
import type { OutboundMessage } from "./types";

const MAX_NAME_CHARACTERS = Math.max(DISPLAY_NAME_MAX_LENGTH, WORKSPACE_NAME_MAX_LENGTH);
const ELLIPSIS = "...";

/**
 * Controls, line and paragraph separators, and bidirectional overrides.
 * Removing them keeps a name on one line and stops it reordering the text
 * around it.
 */
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;

export function cleanName(value: string, fallback: string): string {
  const collapsed = value.replace(UNSAFE_NAME_CHARACTERS, " ").replace(/\s+/g, " ").trim();
  if (collapsed === "") {
    return fallback;
  }
  const characters = Array.from(collapsed);
  return characters.length > MAX_NAME_CHARACTERS
    ? `${characters.slice(0, MAX_NAME_CHARACTERS - ELLIPSIS.length).join("").trimEnd()}${ELLIPSIS}`
    : collapsed;
}

/** The subject limit in `message.ts` is 300 UTF-16 units; a name of this size leaves room for the fixed words. */
const SUBJECT_NAME_MAX_UNITS = 100;

function graphemes(value: string): string[] {
  if (typeof Intl.Segmenter === "function") {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value), (part) => part.segment);
  }
  return Array.from(value);
}

/**
 * Shortens `value` to at most `maxUnits` UTF-16 units, cutting only between
 * graphemes so no surrogate pair, emoji sequence or combining mark is split,
 * and ending with an ellipsis. `fallback` stands in when not even the first
 * grapheme fits.
 */
export function clipToUtf16Units(value: string, maxUnits: number, fallback: string): string {
  if (value.length <= maxUnits) {
    return value;
  }
  const room = maxUnits - ELLIPSIS.length;
  let kept = "";
  for (const grapheme of graphemes(value)) {
    if (kept.length + grapheme.length > room) {
      break;
    }
    kept += grapheme;
  }
  kept = kept.trimEnd();
  return kept === "" ? fallback : `${kept}${ELLIPSIS}`;
}

const WORD = String.raw`[\p{L}\p{N}_-]`;
const HOST_LIKE = new RegExp(String.raw`(?<!${WORD})(?:${WORD}+[.\uff0e])+\p{L}{2,}(?!${WORD})`, "gu");
const IPV4 = /(?<![\d.])\d{1,3}(?:[.\uff0e]\d{1,3}){3}(?![\d.])/g;
const AT_SIGNS = /[@\uff20\ufe6b]/g;
const SCHEME_SEPARATOR = /:\/\//g;
const SCHEME_WITHOUT_SLASHES = /\b(mailto|tel|sms|sip|ftp|file|javascript|data):/gi;
const WWW_PREFIX = /\bwww[.\uff0e]/gi;
const DOTS = /[.\uff0e]/g;

/**
 * Makes a user-controlled name unable to become a link or an address in a mail
 * client, which links bare hosts, `www.` and `user@host` on its own. The
 * pieces that make a link are written in brackets, so `https://evil.example`
 * reads as `https[://]evil[.]example` and `a@b.com` as `a[at]b[.]com`. Names
 * with ordinary dots (`Acme Inc.`, `J. R. R. Tolkien`, `St. Mary's`) are
 * untouched, because a dot only counts when it joins two words with no space
 * and the last one is a word of two or more letters.
 */
export function defang(value: string): string {
  const bracketDots = (match: string): string => match.replace(DOTS, "[.]");
  return value
    .replace(SCHEME_SEPARATOR, "[://]")
    .replace(SCHEME_WITHOUT_SLASHES, "$1[:]")
    .replace(AT_SIGNS, "[at]")
    .replace(WWW_PREFIX, bracketDots)
    .replace(HOST_LIKE, bracketDots)
    .replace(IPV4, bracketDots);
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for an HTML text node or a double- or single-quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

function formatExpiry(expiresAt: string): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const month = date.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${String(date.getUTCDate())} ${month} ${String(date.getUTCFullYear())}`;
}

export interface InviteEmailInput {
  /** The invited address, already validated. */
  readonly to: string;
  readonly workspaceName: string;
  readonly inviterName: string;
  /** The one-time link, built from `APP_URL`. Its token is in the fragment. */
  readonly inviteUrl: string;
  /** ISO timestamp the invite expires at. */
  readonly expiresAt: string;
}

const PRODUCT = "Confab";

export function buildInviteEmail(input: InviteEmailInput): OutboundMessage {
  const workspace = defang(cleanName(input.workspaceName, "a Workspace"));
  const inviter = defang(cleanName(input.inviterName, "An Admin"));
  const expiry = formatExpiry(input.expiresAt);
  const expiryClause = `expires in ${String(TOKEN_LINK_TTL_DAYS)} days${expiry === "" ? "" : ` (on ${expiry})`}`;

  const text = [
    `${inviter} invited you to join ${workspace} on ${PRODUCT}.`,
    "",
    "Accept the invitation:",
    input.inviteUrl,
    "",
    `This link works once and ${expiryClause}. It is meant for this email address only.`,
    "",
    "If you were not expecting this invitation, you can ignore this email.",
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    '<html lang="en"><body style="margin:0;padding:24px;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d4d4d8;border-radius:8px;padding:24px">',
    `<p style="margin:0 0 16px"><strong>${escapeHtml(inviter)}</strong> invited you to join <strong>${escapeHtml(workspace)}</strong> on ${PRODUCT}.</p>`,
    `<p style="margin:0 0 24px"><a href="${escapeHtml(input.inviteUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:6px">Accept the invitation</a></p>`,
    `<p style="margin:0 0 8px;font-size:14px;color:#3f3f46">If the button does not work, copy this link into your browser:</p>`,
    `<p style="margin:0 0 16px;font-size:14px;word-break:break-all"><a href="${escapeHtml(input.inviteUrl)}" style="color:#1d4ed8">${escapeHtml(input.inviteUrl)}</a></p>`,
    `<p style="margin:0 0 8px;font-size:14px;color:#3f3f46">This link works once and ${escapeHtml(expiryClause)}. It is meant for this email address only.</p>`,
    '<p style="margin:0;font-size:14px;color:#3f3f46">If you were not expecting this invitation, you can ignore this email.</p>',
    "</div>",
    "</body></html>",
    "",
  ].join("\n");

  return {
    to: input.to,
    subject: `You are invited to join ${clipToUtf16Units(workspace, SUBJECT_NAME_MAX_UNITS, "a Workspace")} on ${PRODUCT}`,
    text,
    html,
  };
}

export interface TestEmailInput {
  /** The signed-in Admin's own address. */
  readonly to: string;
  readonly workspaceName: string;
  readonly adminName: string;
}

export function buildTestEmail(input: TestEmailInput): OutboundMessage {
  const workspace = defang(cleanName(input.workspaceName, "your Workspace"));
  const admin = defang(cleanName(input.adminName, "an Admin"));

  const text = [
    `This is a test message from ${workspace} on ${PRODUCT}.`,
    "",
    `${admin} asked for it from the Workspace settings page. If you can read this, outbound email is working.`,
    "",
    "No action is needed.",
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    '<html lang="en"><body style="margin:0;padding:24px;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d4d4d8;border-radius:8px;padding:24px">',
    `<p style="margin:0 0 16px">This is a test message from <strong>${escapeHtml(workspace)}</strong> on ${PRODUCT}.</p>`,
    `<p style="margin:0 0 16px"><strong>${escapeHtml(admin)}</strong> asked for it from the Workspace settings page. If you can read this, outbound email is working.</p>`,
    '<p style="margin:0;font-size:14px;color:#3f3f46">No action is needed.</p>',
    "</div>",
    "</body></html>",
    "",
  ].join("\n");

  return { to: input.to, subject: `${PRODUCT} test email`, text, html };
}

export interface PasswordResetEmailInput {
  /** The address of an active Member, already validated. */
  readonly to: string;
  readonly workspaceName: string;
  /** The Member's display name. */
  readonly memberName: string;
  /** The one-time link, built from `APP_URL`. Its token is in the fragment. */
  readonly resetUrl: string;
}

/**
 * The self-service reset mail. It does not say who asked: the request came
 * from the sign-in page and nobody is signed in, so Confab does not know.
 * Ignoring it is safe, and the only link is the one built from `APP_URL`.
 */
export function buildPasswordResetEmail(input: PasswordResetEmailInput): OutboundMessage {
  return buildResetEmail(input, {
    asker: "Someone",
    askerNote: " We do not know who asked.",
    ifYours: "If it was you, choose a new password here:",
    lifetime: `in ${String(SELF_SERVICE_RESET_TTL_MINUTES / 60)} hour`,
    ifNotYours:
      "If it was not you, you can ignore this email. Your password has not changed, and the link does nothing unless someone opens it.",
  });
}

export interface AdminPasswordResetEmailInput extends PasswordResetEmailInput {
  /** The display name of the Admin who started the reset. */
  readonly adminName: string;
  /** ISO timestamp the link expires at. */
  readonly expiresAt: string;
}

/** The mail for a reset an Admin started. The Admin never sees the link in it. */
export function buildAdminPasswordResetEmail(input: AdminPasswordResetEmailInput): OutboundMessage {
  const expiry = formatExpiry(input.expiresAt);
  return buildResetEmail(input, {
    asker: defang(cleanName(input.adminName, "An Admin")),
    askerNote: " Only you were sent this link.",
    ifYours: "To choose a new password, open:",
    lifetime: `in ${String(TOKEN_LINK_TTL_DAYS)} days${expiry === "" ? "" : ` (on ${expiry})`}`,
    ifNotYours:
      "If you did not ask for this, you can ignore this email, or cancel the link in Confab. Your password has not changed.",
  });
}

interface ResetEmailWording {
  readonly asker: string;
  readonly askerNote: string;
  readonly ifYours: string;
  readonly lifetime: string;
  readonly ifNotYours: string;
}

function buildResetEmail(input: PasswordResetEmailInput, wording: ResetEmailWording): OutboundMessage {
  const workspace = defang(cleanName(input.workspaceName, "your Workspace"));
  const member = defang(cleanName(input.memberName, "there"));

  const text = [
    `Hi ${member},`,
    "",
    `${wording.asker} asked to reset the password for your account in ${workspace} on ${PRODUCT}.${wording.askerNote}`,
    "",
    wording.ifYours,
    input.resetUrl,
    "",
    `This link works once and expires ${wording.lifetime}.`,
    "",
    wording.ifNotYours,
    "",
  ].join("\n");

  const html = [
    "<!doctype html>",
    '<html lang="en"><body style="margin:0;padding:24px;background:#f4f4f5;color:#18181b;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d4d4d8;border-radius:8px;padding:24px">',
    `<p style="margin:0 0 16px">Hi <strong>${escapeHtml(member)}</strong>,</p>`,
    `<p style="margin:0 0 16px">${escapeHtml(wording.asker)} asked to reset the password for your account in <strong>${escapeHtml(workspace)}</strong> on ${PRODUCT}.${wording.askerNote}</p>`,
    `<p style="margin:0 0 24px"><a href="${escapeHtml(input.resetUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:6px">Choose a new password</a></p>`,
    `<p style="margin:0 0 8px;font-size:14px;color:#3f3f46">If the button does not work, copy this link into your browser:</p>`,
    `<p style="margin:0 0 16px;font-size:14px;word-break:break-all"><a href="${escapeHtml(input.resetUrl)}" style="color:#1d4ed8">${escapeHtml(input.resetUrl)}</a></p>`,
    `<p style="margin:0 0 8px;font-size:14px;color:#3f3f46">This link works once and expires ${wording.lifetime}.</p>`,
    `<p style="margin:0;font-size:14px;color:#3f3f46">${wording.ifNotYours}</p>`,
    "</div>",
    "</body></html>",
    "",
  ].join("\n");

  return {
    to: input.to,
    subject: `Reset your password in ${clipToUtf16Units(workspace, SUBJECT_NAME_MAX_UNITS, "your Workspace")} on ${PRODUCT}`,
    text,
    html,
  };
}
