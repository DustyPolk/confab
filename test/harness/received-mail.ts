import type { SmtpMessageRecord, StartedFakeSmtpServer } from "./fake-smtp-server";
import { pollUntil } from "./poll";

/** A message as a mail client would read it: headers unfolded, parts decoded. */
export interface ReceivedMail {
  readonly envelopeFrom: string;
  readonly envelopeTo: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  /** `Subject` with RFC 2047 encoded words decoded. */
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly raw: string;
  readonly tls: boolean;
  readonly authenticatedAs: string | null;
}

function decodeQuotedPrintable(value: string): string {
  const joined = value.replace(/=\r\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < joined.length; index += 1) {
    if (joined[index] === "=") {
      bytes.push(Number.parseInt(joined.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(joined.charCodeAt(index));
    }
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

/** RFC 2047: whitespace between two adjacent encoded words is not part of the text. */
function decodeEncodedWords(value: string): string {
  const word = /=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g;
  const collapsed = value.replace(/(\?=)\s+(?==\?UTF-8\?B\?)/g, "$1");
  return collapsed.replace(word, (_whole, encoded: string) => Buffer.from(encoded, "base64").toString("utf8"));
}

/** Parses what the fake server recorded into the parts the tests assert on. */
export function parseReceivedMail(record: SmtpMessageRecord): ReceivedMail {
  const split = record.data.indexOf("\r\n\r\n");
  const headerText = record.data.slice(0, split).replace(/\r\n[ \t]/g, " ");
  const body = record.data.slice(split + 4);
  const headers: Record<string, string> = {};
  for (const line of headerText.split("\r\n")) {
    const colon = line.indexOf(":");
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  const boundary = /boundary="([^"]+)"/.exec(headers["content-type"] ?? "")?.[1] ?? "";
  const parts = body.split(`--${boundary}`).slice(1, -1);
  const part = (type: string): string => {
    const found = parts.find((candidate) => candidate.includes(`Content-Type: ${type}`));
    if (found === undefined) {
      throw new Error(`message has no ${type} part`);
    }
    return decodeQuotedPrintable(found.slice(found.indexOf("\r\n\r\n") + 4).replace(/^\r\n/, "").replace(/\r\n$/, ""));
  };
  return {
    envelopeFrom: record.from,
    envelopeTo: record.to,
    headers,
    subject: decodeEncodedWords(headers["subject"] ?? ""),
    text: part("text/plain"),
    html: part("text/html"),
    raw: record.data,
    tls: record.tls,
    authenticatedAs: record.authenticatedAs,
  };
}

/** Every message the server received for one recipient address, oldest first. */
export function mailTo(smtp: StartedFakeSmtpServer, address: string): ReceivedMail[] {
  return smtp.messages.filter((message) => message.to.includes(`<${address}>`)).map(parseReceivedMail);
}

/**
 * Waits for the n-th message to an address. An awaited send has already
 * finished when its response returns, but a later phase sends after the
 * response, so tests poll instead of asserting right away.
 */
export function waitForMailTo(
  smtp: StartedFakeSmtpServer,
  address: string,
  options: { count?: number; timeoutMs?: number } = {},
): Promise<ReceivedMail[]> {
  const count = options.count ?? 1;
  return pollUntil(
    () => {
      const found = mailTo(smtp, address);
      return found.length >= count ? found : undefined;
    },
    { timeoutMs: options.timeoutMs ?? 5_000, intervalMs: 25, description: `mail to ${address}` },
  );
}

/** The one-time link in a message's text part. */
export function linkInMail(mail: ReceivedMail): string {
  const match = /https?:\/\/\S+#\S+/.exec(mail.text);
  if (match === null) {
    throw new Error(`no link in mail text:\n${mail.text}`);
  }
  return match[0];
}
