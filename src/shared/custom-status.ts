/**
 * Custom status: what a Member says they are up to, as one emoji, a short plain
 * text, or both. Everyone in the Workspace sees it. It has nothing to do with
 * Presence, which says whether someone is connected (ADR-0007).
 */
import type { CustomStatus } from "./api";
import { isInstant } from "./page-query";
import { validateReactionEmoji } from "./reactions";

export const CUSTOM_STATUS_MAX_CHARACTERS = 80;

/** The furthest ahead a Custom status can end: a year, also when it has a leap day. */
export const CUSTOM_STATUS_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

/** Control characters, and the separators that start a new line. */
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;

export type SetCustomStatusInputResult =
  | { ok: true; values: CustomStatus }
  | { ok: false; fields: Record<string, string> };

/** What is wrong with a text, after trimming; null when nothing is. */
function textError(text: string): string | null {
  if (NOT_ONE_LINE.test(text)) {
    return "The text must be one line, without control characters.";
  }
  return Array.from(text).length > CUSTOM_STATUS_MAX_CHARACTERS
    ? `The text can be at most ${CUSTOM_STATUS_MAX_CHARACTERS} characters.`
    : null;
}

/**
 * Checks the body of PUT /api/auth/me/custom-status. Whether the end is one that
 * can be set depends on the server's clock.
 */
export function validateSetCustomStatusInput(
  raw: Record<string, unknown>,
): SetCustomStatusInputResult {
  const fields = new Map<string, string>();
  for (const key of Object.keys(raw)) {
    if (key !== "emoji" && key !== "text" && key !== "endsAt") {
      fields.set(key, "Unsupported field.");
    }
  }
  const emoji = raw.emoji ?? null;
  if (emoji !== null && !validateReactionEmoji(emoji).ok) {
    fields.set("emoji", "Choose one Unicode emoji.");
  }
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (raw.text !== undefined && typeof raw.text !== "string") {
    fields.set("text", "The text of a Custom status must be text.");
  } else {
    const error = textError(text);
    if (error !== null) {
      fields.set("text", error);
    } else if (text === "" && emoji === null) {
      fields.set("text", "Choose an emoji or write a text.");
    }
  }
  const endsAt = raw.endsAt ?? null;
  if (endsAt !== null && !isInstant(endsAt)) {
    fields.set("endsAt", "The end must be an ISO 8601 UTC instant.");
  }
  return fields.size > 0
    ? { ok: false, fields: Object.fromEntries(fields) }
    : { ok: true, values: { emoji: emoji as string | null, text, endsAt: endsAt as string | null } };
}

/** Whether it counts at this moment. An ended one is the same as none. */
export const customStatusCounts = ({ endsAt }: CustomStatus, nowMs: number): boolean =>
  endsAt === null || Date.parse(endsAt) > nowMs;

/** Strict check for realtime frames. */
export function isCustomStatus(value: unknown): value is CustomStatus {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 3) {
    return false;
  }
  const { emoji, text, endsAt } = value as Record<string, unknown>;
  return (
    (emoji === null || validateReactionEmoji(emoji).ok) &&
    typeof text === "string" &&
    textError(text) === null &&
    (emoji !== null || text !== "") &&
    (endsAt === null || isInstant(endsAt))
  );
}
