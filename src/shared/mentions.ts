/**
 * Structured direct-mention rules and pure composer helpers shared by the
 * Worker, the web client, and unit tests.
 *
 * A Mention is a structured link between a Message and one active Member who
 * was addressed by a direct `@handle` token and has access to the Message's
 * Conversation. Only direct handles resolve:
 * - reserved channel-wide words (`@channel`, `@here`, `@everyone`) never become
 *   Mentions, even if a User happens to own that Handle;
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
import type { MemberDirectoryEntry } from "./api";
import { parseMarkdown, type BlockNode, type InlineNode } from "./markdown";

/** Channel-wide mention words that are never structured Mentions in v1. */
export const RESERVED_MENTION_HANDLES = ["channel", "here", "everyone"] as const;

const RESERVED_HANDLES: ReadonlySet<string> = new Set(RESERVED_MENTION_HANDLES);

/** Whether a Handle is one of the reserved channel-wide mention words. */
export function isReservedMentionHandle(handle: string): boolean {
  return RESERVED_HANDLES.has(handle.toLowerCase());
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
    }
  }
}

/**
 * Extracts the unique direct-mention Handles in a Message body, lowercased and
 * in first-occurrence order. Reserved words are excluded; whether a candidate
 * resolves to an active Member with Conversation access is decided by the
 * Worker inside the Message transaction.
 */
export function extractMentionHandles(body: string): string[] {
  const handles: string[] = [];
  const seen = new Set<string>();
  visitBlocks(parseMarkdown(body), (handle) => {
    if (isReservedMentionHandle(handle) || seen.has(handle)) {
      return;
    }
    seen.add(handle);
    handles.push(handle);
  });
  return handles;
}

/** One `@query` token being typed at the caret in a composer. */
export interface MentionQuery {
  /** Index of the `@` that starts the token. */
  start: number;
  /** Caret index (exclusive end of the `@query` token). */
  end: number;
  /** Typed characters after `@`, without the `@` and without surrounding text. */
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

function compareHandles(left: MemberDirectoryEntry, right: MemberDirectoryEntry): number {
  const byHandle = left.handle.localeCompare(right.handle);
  if (byHandle !== 0) {
    return byHandle;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Filters eligible Conversation Members for the typed query. Reserved
 * channel-wide words are always excluded; an empty query lists every eligible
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
  const before = text.slice(0, target.start);
  const after = text.slice(target.end);
  const inserted = `@${member.handle}`;
  const existingWhitespace = /^\s+/.exec(after)?.[0] ?? "";
  const trailingSpace = existingWhitespace.length === 0 ? " " : "";
  const value = before + inserted + trailingSpace + after;
  const caret =
    before.length + inserted.length + (trailingSpace.length > 0 ? 1 : existingWhitespace.length);
  return { value, caret };
}
