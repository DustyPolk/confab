/**
 * Pure Reaction contract helpers shared by the Worker, the web client, and
 * unit tests: the Unicode emoji validation rule, Reaction summary aggregation,
 * strict summary validation for realtime frames, and the built-in picker list.
 *
 * Emoji rule (the API's single source of truth):
 * a Reaction emoji must be exactly one Unicode emoji sequence — a pictographic
 * base with optional emoji presentation selector (U+FE0F) and optional
 * skin-tone modifier, a regional-indicator flag pair, a keycap sequence
 * (`0-9`, `#`, or `*` with U+20E3), or a tag-sequence flag — optionally joined
 * into one ZWJ (U+200D) sequence. The value is not trimmed or normalized:
 * surrounding whitespace, control characters, invisible characters other than
 * the emoji joiners/selectors above, ASCII text, arbitrary symbols, and
 * multiple adjacent emoji are rejected. A practical bound of
 * `REACTION_EMOJI_MAX_CODE_POINTS` code points keeps every real Unicode emoji
 * sequence (including family and kiss ZWJ sequences and tag flags) valid while
 * rejecting overlong chains. The exact code-point sequence is the storage key, so
 * `❤` and `❤️` are distinct Reactions.
 *
 * Custom emoji:
 * a Reaction may also be `:name:` of a Custom emoji (`custom-emoji.ts`). This module
 * checks only its form. The server takes a new one only while that emoji exists;
 * one that was removed since stays, and shows as its name.
 *
 * Summary rule:
 * Reaction summaries are viewer-specific (`reactedByMe`) and deterministic:
 * groups are ordered by `count` descending and then by emoji in Unicode
 * code-point order; reactors are ordered by reaction creation time ascending
 * and then by User ID. Reactor identities are email-free `MessageAuthor`
 * references with derived Avatars.
 *
 * Picker scope:
 * `REACTION_PICKER_EMOJIS` is the built-in picker's fixed grid of common
 * Unicode emoji; it is intentionally a small curated set (no skin-tone variants
 * or search). The field above the grid finds Custom emoji by name, and takes any
 * other Unicode emoji, validated with the same rule via `validateReactionEmojiEntry`,
 * so the API's full Unicode contract is reachable in the browser.
 */
import { isImportedPerson } from "./slack-import";
import { deriveAvatar, isAvatar } from "./avatar";
import type { MessageAuthor, ReactionSummary } from "./api";
import { customEmojiNameIn } from "./custom-emoji";
import type { ValidationResult } from "./validation";

/** Maximum Unicode code points in one Reaction emoji (real sequences use at most 10-11). */
export const REACTION_EMOJI_MAX_CODE_POINTS = 16;

/** Maximum distinct Reaction emoji allowed on a single Message (additional Members may still add an already-present emoji). */
export const MAX_DISTINCT_REACTIONS_PER_MESSAGE = 50;

/** Fast-path bound on UTF-16 code units before counting code points. */
const REACTION_EMOJI_MAX_UTF16_LENGTH = REACTION_EMOJI_MAX_CODE_POINTS * 2;

const PICTOGRAPHIC = "\\p{Extended_Pictographic}";
const EMOJI_MODIFIER = "\\p{Emoji_Modifier}";
const VARIATION_SELECTOR_16 = "\\uFE0F";
const ZERO_WIDTH_JOINER = "\\u200D";
const REGIONAL_INDICATOR = "[\\u{1F1E6}-\\u{1F1FF}]";
const KEYCAP = "[0-9#*]\\uFE0F?\\u20E3";
const TAG_SEQUENCE = "\\u{1F3F4}[\\u{E0020}-\\u{E007F}]+\\u{E007F}";

/**
 * One emoji "core" segment: a pictographic base with optional VS16 and skin
 * tone, a regional-indicator flag pair, a keycap, or a tag-sequence flag.
 */
const EMOJI_CORE = `(?:${PICTOGRAPHIC}${VARIATION_SELECTOR_16}?${EMOJI_MODIFIER}?|${REGIONAL_INDICATOR}{2}|${KEYCAP}|${TAG_SEQUENCE})`;

/**
 * Exactly one emoji: one core, optionally followed by ZWJ-joined cores. The
 * anchors and single-sequence shape reject adjacent emoji and surrounding text.
 */
const REACTION_EMOJI_PATTERN = new RegExp(`^(?:${EMOJI_CORE})(?:${ZERO_WIDTH_JOINER}${EMOJI_CORE})*$`, "u");

const ONLY_EMOJI_PATTERN = new RegExp(`${EMOJI_CORE}(?:${ZERO_WIDTH_JOINER}${EMOJI_CORE})*|\\s+|(.)`, "gsu");

/** How many Unicode emoji a text holds, or null when it holds anything else but spaces. */
export function countOnlyEmoji(text: string): number | null {
  let count = 0;
  for (const [part, other] of text.matchAll(ONLY_EMOJI_PATTERN)) {
    if (other !== undefined) {
      return null;
    }
    count += part.trim() === "" ? 0 : 1;
  }
  return count;
}

/** Validates one Reaction emoji: a Unicode emoji, or `:name:` in the form of a Custom emoji's. */
export function validateReactionEmoji(raw: unknown): ValidationResult<string> {
  return typeof raw === "string" && customEmojiNameIn(raw) !== null
    ? { ok: true, value: raw }
    : validateUnicodeEmoji(raw);
}

/**
 * Validates one Unicode emoji. Missing/non-string values and invalid
 * sequences are rejected with messages that never echo the submitted value.
 */
export function validateUnicodeEmoji(raw: unknown): ValidationResult<string> {
  if (raw === undefined || raw === null) {
    return { ok: false, message: "Reaction emoji is required." };
  }
  if (typeof raw !== "string") {
    return { ok: false, message: "Reaction emoji must be text." };
  }
  if (raw.length === 0) {
    return { ok: false, message: "Reaction emoji is required." };
  }
  if (
    raw.length > REACTION_EMOJI_MAX_UTF16_LENGTH ||
    Array.from(raw).length > REACTION_EMOJI_MAX_CODE_POINTS
  ) {
    return { ok: false, message: "Reaction emoji is too long." };
  }
  if (!REACTION_EMOJI_PATTERN.test(raw)) {
    return { ok: false, message: "Reaction must be a single Unicode emoji." };
  }
  return { ok: true, value: raw };
}

/**
 * Validates free-text emoji entry in the Reactions picker. Surrounding
 * whitespace is trimmed for entry convenience only (mobile keyboards and
 * pasted text often include it); the trimmed value is then checked with the
 * same `validateUnicodeEmoji` rule the API enforces. The API itself never
 * trims or normalizes, and the emoji sequence is otherwise untouched, so `❤`
 * and `❤️` remain distinct.
 */
export function validateReactionEmojiEntry(raw: string): ValidationResult<string> {
  return validateUnicodeEmoji(raw.trim());
}

export interface AddReactionFormValues {
  emoji: string;
}

export type AddReactionValidationResult =
  | { ok: true; values: AddReactionFormValues }
  | { ok: false; fields: Record<string, string> };

/**
 * Validates the add-Reaction body: exactly one `emoji` field holding a valid
 * emoji. Every other field is rejected explicitly rather than silently
 * ignored, using own properties so unusual keys (for example `__proto__`) are
 * reported without mutating a prototype; error messages never echo submitted
 * values.
 */
export function validateAddReactionInput(
  raw: Record<string, unknown> | AddReactionFormValues,
): AddReactionValidationResult {
  const record = raw as Record<string, unknown>;
  const errors = new Map<string, string>();

  for (const key of Object.keys(record)) {
    if (key !== "emoji") {
      errors.set(key, "Only the Reaction emoji can be set.");
    }
  }

  const emoji = validateReactionEmoji(record.emoji);
  if (!emoji.ok) {
    errors.set("emoji", emoji.message);
  }

  if (!emoji.ok || errors.size > 0) {
    return { ok: false, fields: Object.fromEntries(errors) };
  }
  return { ok: true, values: { emoji: emoji.value } };
}

/**
 * One Reaction row joined with its reactor's email-free display data, as read
 * from storage. The aggregation helpers below are pure and never touch SQLite.
 */
export interface ReactionAggregateRow {
  messageId: string;
  userId: string;
  emoji: string;
  /** Reaction creation time (ISO-8601 UTC); re-adding after removal creates a new row. */
  createdAt: string;
  handle: string;
  displayName: string;
  avatarId?: string | null;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Deterministic Unicode code-point order (stable across engines, unlike UTF-16 order). */
function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left);
  const rightPoints = Array.from(right);
  const shared = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < shared; index += 1) {
    const leftPoint = leftPoints[index]?.codePointAt(0) ?? 0;
    const rightPoint = rightPoints[index]?.codePointAt(0) ?? 0;
    if (leftPoint !== rightPoint) {
      return leftPoint - rightPoint;
    }
  }
  return leftPoints.length - rightPoints.length;
}

/**
 * Aggregates raw Reaction rows for ONE Message into deterministic, viewer-aware
 * summaries: groups ordered by count descending then emoji code-point order;
 * reactors ordered by reaction creation time then User ID. Reactor identities
 * are email-free author references with derived Avatars.
 */
export function buildReactionSummaries(
  rows: readonly ReactionAggregateRow[],
  viewerUserId: string,
): ReactionSummary[] {
  const rowsByEmoji = new Map<string, ReactionAggregateRow[]>();
  for (const row of rows) {
    const existing = rowsByEmoji.get(row.emoji);
    if (existing === undefined) {
      rowsByEmoji.set(row.emoji, [row]);
    } else {
      existing.push(row);
    }
  }

  const summaries: ReactionSummary[] = [];
  for (const [emoji, emojiRows] of rowsByEmoji) {
    const ordered = [...emojiRows].sort(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.userId, right.userId),
    );
    const reactors: MessageAuthor[] = ordered.map((entry) => ({
      id: entry.userId,
      handle: entry.handle,
      displayName: entry.displayName,
      avatar: deriveAvatar(entry.handle, entry.displayName, entry.avatarId),
    }));
    summaries.push({
      emoji,
      count: reactors.length,
      reactors,
      reactedByMe: ordered.some((entry) => entry.userId === viewerUserId),
    });
  }

  return summaries.sort(
    (left, right) => right.count - left.count || compareCodePoints(left.emoji, right.emoji),
  );
}

/**
 * Aggregates rows across several Messages into one map keyed by Message ID.
 * Messages without Reactions are simply absent from the map.
 */
export function buildReactionsByMessage(
  rows: readonly ReactionAggregateRow[],
  viewerUserId: string,
): Map<string, ReactionSummary[]> {
  const rowsByMessage = new Map<string, ReactionAggregateRow[]>();
  for (const row of rows) {
    const existing = rowsByMessage.get(row.messageId);
    if (existing === undefined) {
      rowsByMessage.set(row.messageId, [row]);
    } else {
      existing.push(row);
    }
  }
  const summaries = new Map<string, ReactionSummary[]>();
  for (const [messageId, messageRows] of rowsByMessage) {
    summaries.set(messageId, buildReactionSummaries(messageRows, viewerUserId));
  }
  return summaries;
}

/** Formats reactors as "Display Name (@handle)" entries in summary order (never email-bearing). */
export function formatReactionReactors(reactors: readonly MessageAuthor[]): string {
  return reactors
    .map(({ id, displayName, handle }) =>
      isImportedPerson(id) ? displayName : `${displayName} (@${handle})`,
    )
    .join(", ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REACTOR_KEYS = ["avatar", "displayName", "handle", "id"] as const;
const SUMMARY_KEYS = ["count", "emoji", "reactedByMe", "reactors"] as const;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const ownKeys = Object.keys(value);
  return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * Strict email-free reactor reference check: the four author fields and nothing
 * else, so an email (or any unexpected field) in a Reaction payload is rejected
 * by the realtime parser rather than displayed.
 */
function isReactionReactor(value: unknown): value is MessageAuthor {
  if (!isRecord(value) || !hasExactKeys(value, REACTOR_KEYS)) {
    return false;
  }
  if (!isAvatar(value.avatar)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.handle === "string" &&
    value.handle.length > 0 &&
    typeof value.displayName === "string" &&
    value.displayName.length > 0
  );
}

/**
 * Narrows one Reaction summary from a realtime frame: a valid emoji, a
 * positive integer count equal to the number of distinct email-free reactors,
 * and a boolean `reactedByMe`. Unknown fields are rejected so a malformed or
 * privacy-leaking frame is ignored instead of trusted.
 */
export function isReactionSummary(value: unknown): value is ReactionSummary {
  if (!isRecord(value) || !hasExactKeys(value, SUMMARY_KEYS)) {
    return false;
  }
  const { emoji, count, reactors, reactedByMe } = value;
  if (typeof emoji !== "string" || !validateReactionEmoji(emoji).ok) {
    return false;
  }
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
    return false;
  }
  if (typeof reactedByMe !== "boolean" || !Array.isArray(reactors)) {
    return false;
  }
  if (reactors.length !== count) {
    return false;
  }
  const seenUserIds = new Set<string>();
  for (const reactor of reactors) {
    if (!isReactionReactor(reactor) || seenUserIds.has(reactor.id)) {
      return false;
    }
    seenUserIds.add(reactor.id);
  }
  return true;
}

/** Validates a Message's `reactions` array: summaries with distinct emoji groups. */
export function isReactionSummaryList(value: unknown): value is ReactionSummary[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const seenEmoji = new Set<string>();
  for (const entry of value) {
    if (!isReactionSummary(entry) || seenEmoji.has(entry.emoji)) {
      return false;
    }
    seenEmoji.add(entry.emoji);
  }
  return true;
}

/**
 * The built-in picker's fixed grid of common Unicode emoji. This is a UI
 * convenience only: the picker's free-entry field and the API accept any emoji
 * satisfying `validateReactionEmoji`.
 */
export const REACTION_PICKER_EMOJIS: readonly string[] = [
  "😀",
  "😂",
  "😊",
  "😍",
  "🥰",
  "😎",
  "🤔",
  "😮",
  "😢",
  "😡",
  "🥳",
  "🤯",
  "😅",
  "🤷",
  "🙌",
  "👍",
  "👎",
  "👏",
  "🙏",
  "🤝",
  "💪",
  "👀",
  "🙇",
  "🫡",
  "🤞",
  "👌",
  "🫶",
  "❤️",
  "🔥",
  "✨",
  "🎉",
  "🎊",
  "💯",
  "✅",
  "❌",
  "⚠️",
  "❓",
  "❗",
  "🆗",
  "🚀",
  "🐛",
  "🔧",
  "📌",
  "📈",
  "💡",
  "🧠",
  "🎯",
  "🏆",
  "☕",
  "🍕",
  "🍻",
  "🎂",
  "🌟",
  "💬",
  "🔒",
];
