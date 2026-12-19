/**
 * The fixed email templates. Each is a pure function from validated values to
 * an `OutboundMessage`. The mail module treats `html` as opaque, so every
 * user-controlled value (Workspace name, display names) is HTML-escaped here
 * and collapsed to one clean line first; the text part never contains markup.
 * Bodies are quoted-printable, so the templates stay ASCII.
 */
import { TOKEN_LINK_TTL_DAYS } from "../auth/one-time-token";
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

/** The subject limit in `message.ts` is 300 UTF-16 units; two names of this size leave room for the fixed words. */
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
  const workspace = cleanName(input.workspaceName, "a Workspace");
  const inviter = cleanName(input.inviterName, "An Admin");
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
    subject: `${clipToUtf16Units(inviter, SUBJECT_NAME_MAX_UNITS, "An Admin")} invited you to join ${clipToUtf16Units(workspace, SUBJECT_NAME_MAX_UNITS, "a Workspace")} on ${PRODUCT}`,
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
  const workspace = cleanName(input.workspaceName, "your Workspace");
  const admin = cleanName(input.adminName, "an Admin");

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
