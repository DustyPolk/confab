import { isAddrSpec } from "./address";
import { encodePhrase, encodeQuotedPrintable, encodeUnstructured, formatMailDate } from "./mime";
import type { InvalidMessageField, MailSender, OutboundMessage } from "./types";

/** Upper bound on the finished message, so one send cannot buffer without limit. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_SUBJECT_LENGTH = 300;
const MAX_BODY_LENGTH = 100_000;

export interface BuildInput {
  readonly from: MailSender;
  readonly message: OutboundMessage;
  /** Domain for the `Message-ID` (the `APP_URL` host, or the sender's domain). */
  readonly messageIdDomain: string;
  readonly now: Date;
  /** Random, unguessable, `[A-Za-z0-9]` only. Used in `Message-ID` and the MIME boundary. */
  readonly token: string;
}

export type BuildResult =
  | {
      readonly ok: true;
      /** Complete message with CRLF line endings, not yet dot-stuffed. */
      readonly raw: string;
      readonly messageId: string;
    }
  | { readonly ok: false; readonly field: InvalidMessageField };

const fail = (field: InvalidMessageField): BuildResult => ({ ok: false, field });

function encodeBody(value: string): string | null {
  if (value.includes("\u0000") || value.length > MAX_BODY_LENGTH) {
    return null;
  }
  return encodeQuotedPrintable(value);
}

/**
 * Builds a complete `multipart/alternative` message (plain text, then HTML).
 * Pure: the clock and the randomness come in as arguments. Every value that
 * reaches a header is validated or encoded here, so a Workspace name or a
 * display name containing CR, LF or NUL cannot add a header or end the
 * message.
 */
export function buildMessage(input: BuildInput): BuildResult {
  const { from, message, messageIdDomain, now, token } = input;
  if (!isAddrSpec(from.address)) {
    return fail("from");
  }
  if (!isAddrSpec(message.to)) {
    return fail("to");
  }
  if (message.subject.length > MAX_SUBJECT_LENGTH) {
    return fail("subject");
  }
  const subject = encodeUnstructured(message.subject, "Subject");
  if (subject === null) {
    return fail("subject");
  }
  const fromName = from.name === null ? null : encodePhrase(from.name, "From");
  if (from.name !== null && fromName === null) {
    return fail("from");
  }
  const text = encodeBody(message.text);
  if (text === null) {
    return fail("text");
  }
  const html = encodeBody(message.html);
  if (html === null) {
    return fail("html");
  }
  if (!/^[A-Za-z0-9]{8,64}$/.test(token)) {
    return fail("message");
  }

  const messageId = `<${token}@${messageIdDomain}>`;
  const boundary = `confab-${token}`;
  const fromHeader = fromName === null ? `<${from.address}>` : `${fromName} <${from.address}>`;
  const lines = [
    `Date: ${formatMailDate(now)}`,
    `From: ${fromHeader}`,
    `To: <${message.to}>`,
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    "Auto-Submitted: auto-generated",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    text,
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    html,
    `--${boundary}--`,
    "",
  ];
  const raw = lines.join("\r\n");
  if (new TextEncoder().encode(raw).length > MAX_MESSAGE_BYTES) {
    return fail("message");
  }
  return { ok: true, raw, messageId };
}
