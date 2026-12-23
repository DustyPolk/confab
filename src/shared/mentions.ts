/**
 * Structured direct-mention rules and pure composer helpers shared by the
 * Worker, the web client, and unit tests.
 *
 * A Mention is a structured link between a Message and one active Member who
 * was addressed by a direct `@handle` token and has access to the Message's
 * Conversation. A Channel-wide Mention is one word that alerts many Members at
 * once.
 * - reserved words (`@channel`, `@here`, `@everyone`) are Channel-wide
 *   Mentions, and never mean a User who happens to own that Handle;
 * - unknown, inactive, and non-member Handles remain plain text;
 * - mention-like text inside inline code, fenced code, links, raw HTML tags,
 *   and backslash-escaped `@` is not a candidate (the Markdown parser decides
 *   this, and `extractMentionHandles` walks its AST);
 * - token boundaries reject emails such as `foo@bar` and match the Handle
 *   length/charset rule, case-insensitively, normalizing to lowercase.
 *
 * The composer helpers detect the `@query` token at the caret, filter eligible
 * Conversation Members, and replace the token with `@handle ` without touching
 * surrounding text. They mirror the parser boundaries so suggestions appear
 * exactly where a Mention can resolve.
 */
import type { ChannelMention, MemberDirectoryEntry, Message } from "./api";
import { parseMarkdown, type BlockNode, type InlineNode } from "./markdown";

/** Words for Channel-wide Mentions. No new User can take one as a Handle. */
export const RESERVED_MENTION_HANDLES = ["channel", "here", "everyone"] as const;

const RESERVED_HANDLES: ReadonlySet<string> = new Set(RESERVED_MENTION_HANDLES);

/** Whether a Handle is one of the reserved words for Channel-wide Mentions. */
export function isReservedMentionHandle(handle: string): boolean {
  return RESERVED_HANDLES.has(handle.toLowerCase());
}

/**
 * The Channel-wide Mention that a word stands for, or null for any other word:
 * `@everyone` is the same as `@channel`.
 */
function channelMentionOf(handle: string): ChannelMention | null {
  const word = handle.toLowerCase();
  if (word === "here") {
    return "here";
  }
  return isReservedMentionHandle(word) ? "channel" : null;
}

/**
 * Whether `@handle` in a Message shows as the Channel-wide Mention that the
 * Message was sent with. `@channel` reached everyone that `@here` would have.
 */
export function isPartOfChannelMention(sent: ChannelMention | null, handle: string): boolean {
  const word = channelMentionOf(handle);
  return word !== null && sent !== null && (word === sent || sent === "channel");
}

function visitInline(
  nodes: readonly InlineNode[],
  onMention: (handle: string) => void,
): void {
  for (const node of nodes) {
    if (node.type === "mention") {
      onMention(node.handle);
      continue;
    }
    if (
      node.type === "strong" ||
      node.type === "em" ||
      node.type === "strike" ||
      node.type === "link"
    ) {
      visitInline(node.children, onMention);
    }
  }
}

function visitBlocks(
  blocks: readonly BlockNode[],
  onMention: (handle: string) => void,
): void {
  for (const block of blocks) {
    if (block.type === "paragraph") {
      visitInline(block.children, onMention);
    } else if (block.type === "blockquote") {
      visitBlocks(block.children, onMention);
    } else if (block.type === "list") {
      for (const item of block.items) {
        visitInline(item.children, onMention);
        visitBlocks(item.lists, onMention);
      }
    }
  }
}

export interface MentionTokens {
  /** Unique direct-mention Handles, lowercased, in first-occurrence order. Never a reserved word. */
  handles: string[];
  /** The Channel-wide Mentions that the body asks for. */
  channelMentions: ReadonlySet<ChannelMention>;
}

/**
 * Finds the Mentions that a Message body asks for. Whether a Handle resolves to
 * an active Member with Conversation access, and whom a Channel-wide Mention
 * alerts, is decided by the Worker inside the Message transaction.
 */
export function extractMentions(body: string): MentionTokens {
  const handles = new Set<string>();
  const channelMentions = new Set<ChannelMention>();
  visitBlocks(parseMarkdown(body), (handle) => {
    const channelMention = channelMentionOf(handle);
    if (channelMention === null) {
      handles.add(handle);
    } else {
      channelMentions.add(channelMention);
    }
  });
  return { handles: [...handles], channelMentions };
}

/** The Handles that `extractMentions` finds. */
export function extractMentionHandles(body: string): string[] {
  return extractMentions(body).handles;
}

/** The Channel-wide Mention that sending `body` asks for: `channel` includes `here`. */
export function requestedChannelMention({
  channelMentions,
}: Pick<MentionTokens, "channelMentions">): ChannelMention | null {
  if (channelMentions.has("channel")) {
    return "channel";
  }
  return channelMentions.has("here") ? "here" : null;
}

/**
 * Whether a new Message alerts `userId` as a Mention, directly or as part of
 * the Channel. A tab that receives a new Message is open, so `@here` includes it.
 */
export function isMentionedIn(
  message: Pick<Message, "author" | "mentions" | "channelMention">,
  userId: string,
): boolean {
  return (
    message.mentions.some((mention) => mention.id === userId) ||
    (message.channelMention !== null && message.author.id !== userId)
  );
}

/** One `@query` or `:query` token being typed at the caret in a composer. */
export interface MentionQuery {
  /** Index of the `@` or `:` that starts the token. */
  start: number;
  /** Caret index (exclusive end of the token). */
  end: number;
  /** Typed characters after the sign, without it and without surrounding text. */
  query: string;
}

/**
 * Mirrors the Markdown parser's `@handle` boundary rules for a caret position:
 * `@` must start the text or follow a boundary character (not a letter, digit,
 * `_`, `-`, `.`, `+`, `@`, or `\`), and the caret must sit at the end of a
 * 0-32 character `[A-Za-z0-9_-]` run. Returns null when no mention token is
 * being typed.
 */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  if (!Number.isInteger(caret) || caret < 0 || caret > text.length) {
    return null;
  }
  const before = text.slice(0, caret);
  const match = /(^|[^\p{L}\p{N}_@.+\-\\])@([A-Za-z0-9_-]{0,32})$/u.exec(before);
  if (match === null) {
    return null;
  }
  const next = text[caret];
  if (next !== undefined && /[\p{L}\p{N}_@\-]/u.test(next)) {
    return null;
  }
  const query = match[2] ?? "";
  const start = caret - query.length - 1;
  return { start, end: caret, query };
}

/**
 * The part of a Custom emoji's name being typed at the caret, after `:` and at
 * least two characters. Mirrors the parser's boundary rules for `:name:`.
 */
export function findEmojiQuery(text: string, caret: number): MentionQuery | null {
  const word = /\S*$/.exec(text.slice(0, caret))?.[0] ?? "";
  const query = /(?:^|[^\p{L}\p{N}_:/\\]|:[a-z0-9_-]{2,30}:):([a-z0-9_-]{2,30})$/u.exec(word)?.[1];
  const next = text[caret];
  if (
    query === undefined ||
    word.includes("://") ||
    (next !== undefined && /[\p{L}\p{N}_:-]/u.test(next))
  ) {
    return null;
  }
  return { start: caret - query.length - 1, end: caret, query };
}

function compareHandles(left: MemberDirectoryEntry, right: MemberDirectoryEntry): number {
  const byHandle = left.handle.localeCompare(right.handle);
  if (byHandle !== 0) {
    return byHandle;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Filters eligible Conversation Members for the typed query. A Member whose
 * Handle is a reserved word is always excluded; an empty query lists every eligible
 * Member ordered by Handle. Otherwise matches are ordered: Handle prefix,
 * display-name prefix, Handle substring, display-name substring, then Handle.
 */
export function filterMentionCandidates(
  candidates: readonly MemberDirectoryEntry[],
  query: string,
): MemberDirectoryEntry[] {
  const normalized = query.trim().toLowerCase().replace(/^@/, "");
  const eligible = candidates.filter((member) => !isReservedMentionHandle(member.handle));
  if (normalized.length === 0) {
    return [...eligible].sort(compareHandles);
  }
  const ranked: Array<{ member: MemberDirectoryEntry; rank: number }> = [];
  for (const member of eligible) {
    const handle = member.handle.toLowerCase();
    const displayName = member.displayName.toLowerCase();
    let rank: number | null = null;
    if (handle.startsWith(normalized)) {
      rank = 0;
    } else if (displayName.startsWith(normalized)) {
      rank = 1;
    } else if (handle.includes(normalized)) {
      rank = 2;
    } else if (displayName.includes(normalized)) {
      rank = 3;
    }
    if (rank !== null) {
      ranked.push({ member, rank });
    }
  }
  ranked.sort((left, right) => left.rank - right.rank || compareHandles(left.member, right.member));
  return ranked.map((entry) => entry.member);
}

/** The words for Channel-wide Mentions that start with the typed query, `channel` first. */
export function filterChannelMentionWords(query: string): string[] {
  const normalized = query.toLowerCase();
  return RESERVED_MENTION_HANDLES.filter((word) =>
    // `everyone` means the same as `channel`, so it shows only to someone typing it.
    word === "everyone" ? normalized !== "" && word.startsWith(normalized) : word.startsWith(normalized),
  );
}

export interface MentionInsertion {
  value: string;
  /** Caret position after the replacement in `value`. */
  caret: number;
}

/**
 * Replaces the `@query` token with `@handle ` while preserving all text before
 * and after the token. When the text after the caret already starts with
 * whitespace, that whitespace is reused instead of doubling it and the caret is
 * placed after it; otherwise a single separating space is inserted after the
 * Handle. The result is plain text: no HTML is produced or interpreted.
 */
export function applyMentionSelection(
  text: string,
  target: MentionQuery,
  member: Pick<MemberDirectoryEntry, "handle">,
): MentionInsertion {
  return replaceQuery(text, target, `@${member.handle}`);
}

/** Puts `inserted` in place of what was typed so far, with one space behind it. */
export function replaceQuery(text: string, target: MentionQuery, inserted: string): MentionInsertion {
  const before = text.slice(0, target.start);
  const after = text.slice(target.end);
  const existingWhitespace = /^\s+/.exec(after)?.[0] ?? "";
  const trailingSpace = existingWhitespace.length === 0 ? " " : "";
  const value = before + inserted + trailingSpace + after;
  const caret =
    before.length + inserted.length + (trailingSpace.length > 0 ? 1 : existingWhitespace.length);
  return { value, caret };
}

/** Mention-page size defaults and bounds, matching the Message/Thread pager. */
export const MENTION_PAGE_DEFAULT_LIMIT = 50;
export const MENTION_PAGE_MAX_LIMIT = 100;

/** Longest root-Message excerpt carried as Thread context on a Reply Mention. */
export const MENTION_ROOT_EXCERPT_LENGTH = 140;

/**
 * Total ordering key for one Member's Mentions: the Mention creation instant
 * (when the Mention row was written by the send or by the edit that added it)
 * descending, then Message ID descending as a deterministic tiebreak. Because
 * a Message mentions one Member at most once, `(mentionedAt, messageId)` is
 * unique per Member and can drive a gap-free, duplicate-free cursor.
 */
export interface MentionCursor {
  mentionedAt: string;
  messageId: string;
}

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

function isCanonicalInstant(value: string): boolean {
  return value.length > 0 && Number.isFinite(Date.parse(value));
}

function parsePositiveSafeInteger(raw: string): number | null {
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** Formats a Mention ordering key as the opaque cursor returned to clients. */
export function formatMentionCursor(cursor: MentionCursor): string {
  if (!isCanonicalInstant(cursor.mentionedAt) || cursor.mentionedAt.includes("|")) {
    throw new RangeError("A mention cursor requires a valid Mention timestamp.");
  }
  if (
    cursor.messageId.length === 0 ||
    cursor.messageId.includes("|") ||
    /\s/.test(cursor.messageId)
  ) {
    throw new RangeError("A mention cursor requires a non-empty Message ID without separators.");
  }
  return `${cursor.mentionedAt}|${cursor.messageId}`;
}

/** Parses an opaque Mention cursor, returning null for malformed values. */
export function parseMentionCursor(raw: string): MentionCursor | null {
  const separator = raw.indexOf("|");
  if (separator <= 0 || separator === raw.length - 1) {
    return null;
  }
  const mentionedAt = raw.slice(0, separator);
  const messageId = raw.slice(separator + 1);
  if (!isCanonicalInstant(mentionedAt) || mentionedAt.includes("|")) {
    return null;
  }
  if (messageId.length === 0 || messageId.includes("|") || /\s/.test(messageId)) {
    return null;
  }
  return { mentionedAt, messageId };
}

export interface MentionPageQueryInput {
  before?: string | null;
  limit?: string | null;
}

export type MentionPageQueryField = "before" | "limit";
export type MentionPageQueryErrors = Partial<Record<MentionPageQueryField, string>>;

export type MentionPageQueryResult =
  | { ok: true; values: { before: MentionCursor | null; limit: number } }
  | { ok: false; fields: MentionPageQueryErrors };

/**
 * Parses `before` (opaque Mention cursor) and `limit` query parameters for a
 * newest-first Mentions page. Limits default to 50 and cap at 100; malformed
 * values are rejected with field errors.
 */
export function parseMentionPageQuery(input: MentionPageQueryInput): MentionPageQueryResult {
  const fields: MentionPageQueryErrors = {};
  let before: MentionCursor | null = null;
  let limit = MENTION_PAGE_DEFAULT_LIMIT;

  if (input.before !== undefined && input.before !== null) {
    const parsedBefore = parseMentionCursor(input.before);
    if (parsedBefore === null) {
      fields.before = "Cursor must be a valid mention cursor.";
    } else {
      before = parsedBefore;
    }
  }

  if (input.limit !== undefined && input.limit !== null) {
    const parsedLimit = parsePositiveSafeInteger(input.limit);
    if (parsedLimit === null) {
      fields.limit = "Limit must be a positive integer.";
    } else {
      limit = Math.min(parsedLimit, MENTION_PAGE_MAX_LIMIT);
    }
  }

  if (Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { before, limit } };
}

/**
 * Builds a single-line plain-text excerpt of a Thread root's body for Reply
 * Mention context. Whitespace runs collapse to one space, and text longer than
 * `maxLength` Unicode code points is truncated with an ellipsis. The result is
 * safe display text (the client renders it as text, never HTML); an empty or
 * Attachment-only root yields the empty string.
 */
export function mentionRootExcerpt(
  body: string,
  maxLength: number = MENTION_ROOT_EXCERPT_LENGTH,
): string {
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 0;
  const normalized = body.replace(/\s+/g, " ").trim();
  if (normalized.length === 0 || limit === 0) {
    return "";
  }
  const points = Array.from(normalized);
  if (points.length <= limit) {
    return normalized;
  }
  return `${points.slice(0, limit).join("")}…`;
}
