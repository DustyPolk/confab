/** Writing Message Markdown from what a tool sent, and reading its JSON without trusting its shape. */
import { MESSAGE_BODY_MAX_LENGTH } from "../../shared/validation";

export type Json = Readonly<Record<string, unknown>>;

export function asObject(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

export function asList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Text, cut to what a Message can hold, so that no later step works on a megabyte of it. */
export function asText(value: unknown): string {
  return typeof value === "string" ? cut(value, MESSAGE_BODY_MAX_LENGTH) : "";
}

export function cut(text: string, maxLength: number): string {
  // A character is at most two code units, so most text needs no split.
  if (text.length <= maxLength) {
    return text;
  }
  const characters = Array.from(text.slice(0, 2 * maxLength + 2));
  return characters.length <= maxLength
    ? characters.join("")
    : `${characters.slice(0, maxLength - 1).join("")}…`;
}

/** Text on one line that shows as it is, whatever Markdown is in it. */
export function plain(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\\`*_[\]<>~@]/g, "\\$&");
}

export function bold(markdown: string): string {
  return markdown === "" ? "" : `**${markdown}**`;
}

/** A link, or only its label when the address is not one that a Message can link to. */
export function link(label: string, url: string): string {
  if (label === "" || !/^https?:\/\/[^\s\\]+$/i.test(url)) {
    return label;
  }
  return `[${label}](${url.replace(/[()<>]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)})`;
}
