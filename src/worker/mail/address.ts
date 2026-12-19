import type { MailSender } from "./types";

const MAX_ADDRESS_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const MAX_DOMAIN_LENGTH = 253;
const MAX_DISPLAY_NAME_LENGTH = 100;

/** RFC 5322 `atext` runs joined by single dots. No quoted local parts, no comments. */
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** True when `value` is made of C0 controls (CR, LF, NUL, TAB included) or DEL. */
export function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

/** A DNS host name: dot-separated letters-digits-hyphen labels, not an IP address. */
export function isDnsName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_DOMAIN_LENGTH) {
    return false;
  }
  const labels = value.split(".");
  if (!labels.every((label) => DNS_LABEL.test(label))) {
    return false;
  }
  const last = labels[labels.length - 1] ?? "";
  return !/^[0-9]+$/.test(last);
}

/**
 * Whether `value` is exactly one ASCII addr-spec with a DNS domain. The check
 * is strict on purpose: whitespace, angle brackets, commas, quotes, comments,
 * display names and internationalized forms are all refused, so a value that
 * passes can be placed in a header and in an SMTP `<...>` path unescaped.
 */
export function isAddrSpec(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ADDRESS_LENGTH) {
    return false;
  }
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) {
    return false;
  }
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  return (
    local.length <= MAX_LOCAL_LENGTH &&
    LOCAL_PART.test(local) &&
    domain.includes(".") &&
    isDnsName(domain)
  );
}

/** The domain part of a valid addr-spec. */
export function addressDomain(address: string): string {
  return address.slice(address.indexOf("@") + 1);
}

/**
 * Parses `MAIL_FROM`: either a bare addr-spec or `Display Name <addr-spec>`,
 * where the name may be wrapped in double quotes. Returns null for anything
 * else.
 */
export function parseSender(raw: string): MailSender | null {
  const trimmed = raw.trim();
  if (isAddrSpec(trimmed)) {
    return { address: trimmed, name: null };
  }
  const match = /^(.*)<([^<>]*)>$/.exec(trimmed);
  if (match === null) {
    return null;
  }
  const address = (match[2] ?? "").trim();
  let name = (match[1] ?? "").trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1);
  }
  if (!isAddrSpec(address) || hasControlCharacter(name) || name.length > MAX_DISPLAY_NAME_LENGTH) {
    return null;
  }
  if (name.includes('"') || name.includes("\\") || name.includes("<") || name.includes(">")) {
    return null;
  }
  return { address, name: name.length === 0 ? null : name };
}
