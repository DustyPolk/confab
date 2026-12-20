import { isAddrSpec, isDnsName } from "../../shared/validation";
import type { MailSender } from "./types";

const MAX_DISPLAY_NAME_LENGTH = 100;

/** True when `value` is made of C0 controls (CR, LF, NUL, TAB included) or DEL. */
export function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export { isAddrSpec, isDnsName };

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
