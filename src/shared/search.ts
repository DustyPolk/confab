/**
 * Safe full-text Search query parsing, cursor encoding, plain-text highlight
 * calculation, and filter-token helpers shared by the Worker, web client, and
 * unit tests.
 *
 * Security & correctness invariants:
 * - Inline filters (`in:#slug` / `in:slug`, `from:@handle` / `from:handle`,
 *   `has:attachment`) are extracted outside double quotes with case-insensitive
 *   filter keys; duplicate identical filters are idempotent while conflicting
 *   distinct filters set `conflicting: true` (deterministically yielding empty
 *   results).
 * - Every remaining term or quoted phrase is NUL-stripped and double-quote
 *   escaped for SQLite FTS5 (`unicode61`) so arbitrary punctuation, unbalanced
 *   quotes, and FTS5 operators (`NEAR`, `NOT`, `AND`, `OR`, `:`, `^`, `*`) can
 *   never trigger an SQLite syntax error.
 * - Highlight metadata is always plain text + UTF-16 index ranges (`[start, end)`),
 *   never raw HTML, so the frontend renders matches via safe React text nodes.
 */
import type {
  Attachment,
  SearchAttachmentHighlight,
  SearchHighlightRange,
  SearchMatchHighlights,
} from "./api";

export const SEARCH_QUERY_MAX_LENGTH = 256;
export const SEARCH_PAGE_DEFAULT_LIMIT = 25;
export const SEARCH_PAGE_MAX_LIMIT = 50;
export const SEARCH_BODY_EXCERPT_LENGTH = 240;

export type SearchTerm =
  | { readonly kind: "term"; readonly value: string }
  | { readonly kind: "phrase"; readonly value: string };

export interface SearchFilters {
  readonly channelSlug: string | null;
  readonly fromHandle: string | null;
  readonly hasAttachment: boolean;
  /** True when two distinct `in:` or `from:` filters were provided (cannot match any Message). */
  readonly conflicting: boolean;
}

export interface ParsedSearchQuery {
  readonly raw: string;
  readonly filters: SearchFilters;
  readonly terms: readonly SearchTerm[];
  /** Escaped SQLite FTS5 `MATCH` expression, or null for filter-only queries. */
  readonly ftsQuery: string | null;
}

export type ParseSearchQueryResult =
  | { readonly ok: true; readonly value: ParsedSearchQuery }
  | { readonly ok: false; readonly message: string };

export interface SearchCursor {
  readonly createdAt: string;
  readonly messageId: string;
}

export interface SearchPageQueryInput {
  readonly q?: string | null;
  readonly before?: string | null;
  readonly limit?: string | null;
}

export type SearchPageQueryField = "q" | "before" | "limit";
export type SearchPageQueryErrors = Partial<Record<SearchPageQueryField, string>>;

export type SearchPageQueryResult =
  | {
      readonly ok: true;
      readonly values: {
        readonly parsed: ParsedSearchQuery;
        readonly before: SearchCursor | null;
        readonly limit: number;
      };
    }
  | { readonly ok: false; readonly fields: SearchPageQueryErrors };

export interface SearchHighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;
const WORD_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

function characterLength(value: string): number {
  return Array.from(value).length;
}

function sanitizeFtsValue(value: string): string {
  // SQLite's C query parser terminates on NUL bytes; replace them with space.
  return value.replace(/\u0000/g, " ").trim();
}

function formatFtsTerm(term: SearchTerm): string | null {
  const sanitized = sanitizeFtsValue(term.value);
  if (sanitized.length === 0) {
    return null;
  }
  const escaped = sanitized.replace(/"/g, '""');
  if (term.kind === "phrase") {
    return `"${escaped}"`;
  }
  return characterLength(sanitized) >= 2 ? `"${escaped}"*` : `"${escaped}"`;
}

/**
 * Parses a raw Search query string into structured inline filters, plain/phrase
 * terms, and an escaped SQLite FTS5 `MATCH` expression. Rejects empty queries
 * and queries exceeding 256 Unicode code points.
 */
export function parseSearchQuery(raw: string): ParseSearchQueryResult {
  if (characterLength(raw) > SEARCH_QUERY_MAX_LENGTH) {
    return {
      ok: false,
      message: `Search query must be ${SEARCH_QUERY_MAX_LENGTH} characters or fewer.`,
    };
  }

  let channelSlug: string | null = null;
  let fromHandle: string | null = null;
  let hasAttachment = false;
  let conflicting = false;
  const terms: SearchTerm[] = [];

  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index]!)) {
      index += 1;
    }
    if (index >= raw.length) {
      break;
    }

    if (raw[index] === '"') {
      index += 1;
      const start = index;
      while (index < raw.length && raw[index] !== '"') {
        index += 1;
      }
      const content = sanitizeFtsValue(raw.slice(start, index));
      if (index < raw.length && raw[index] === '"') {
        index += 1;
      }
      if (content.length > 0) {
        terms.push({ kind: "phrase", value: content });
      }
      continue;
    }

    const start = index;
    while (index < raw.length && !/\s/.test(raw[index]!)) {
      index += 1;
    }
    const token = raw.slice(start, index);
    const lower = token.toLowerCase();

    if (lower.startsWith("in:")) {
      const value = lower.slice(3).replace(/^#/, "");
      if (value.length > 0) {
        if (channelSlug !== null && channelSlug !== value) {
          conflicting = true;
        } else {
          channelSlug = value;
        }
        continue;
      }
    } else if (lower.startsWith("from:")) {
      const value = lower.slice(5).replace(/^@/, "");
      if (value.length > 0) {
        if (fromHandle !== null && fromHandle !== value) {
          conflicting = true;
        } else {
          fromHandle = value;
        }
        continue;
      }
    } else if (lower === "has:attachment") {
      hasAttachment = true;
      continue;
    }

    const sanitized = sanitizeFtsValue(token);
    if (sanitized.length > 0) {
      terms.push({ kind: "term", value: sanitized });
    }
  }

  const hasAnyFilter =
    channelSlug !== null || fromHandle !== null || hasAttachment || conflicting;
  if (terms.length === 0 && !hasAnyFilter) {
    return { ok: false, message: "Enter a search query or filter." };
  }

  const ftsClauses: string[] = [];
  for (const term of terms) {
    const clause = formatFtsTerm(term);
    if (clause !== null) {
      ftsClauses.push(clause);
    }
  }

  return {
    ok: true,
    value: {
      raw: raw.trim(),
      filters: {
        channelSlug,
        fromHandle,
        hasAttachment,
        conflicting,
      },
      terms,
      ftsQuery: ftsClauses.length > 0 ? ftsClauses.join(" ") : null,
    },
  };
}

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

/** Formats a Search ordering key `(createdAt, messageId)` as an opaque cursor. */
export function formatSearchCursor(cursor: SearchCursor): string {
  if (!isCanonicalInstant(cursor.createdAt) || cursor.createdAt.includes("|")) {
    throw new RangeError("A search cursor requires a valid Message timestamp.");
  }
  if (
    cursor.messageId.length === 0 ||
    cursor.messageId.includes("|") ||
    /\s/.test(cursor.messageId)
  ) {
    throw new RangeError("A search cursor requires a non-empty Message ID without separators.");
  }
  return `${cursor.createdAt}|${cursor.messageId}`;
}

/** Parses an opaque Search cursor, returning null for malformed values. */
export function parseSearchCursor(raw: string): SearchCursor | null {
  const separator = raw.indexOf("|");
  if (separator <= 0 || separator === raw.length - 1) {
    return null;
  }
  const createdAt = raw.slice(0, separator);
  const messageId = raw.slice(separator + 1);
  if (!isCanonicalInstant(createdAt) || createdAt.includes("|")) {
    return null;
  }
  if (messageId.length === 0 || messageId.includes("|") || /\s/.test(messageId)) {
    return null;
  }
  return { createdAt, messageId };
}

/**
 * Validates and parses `q`, optional `before`, and optional `limit` query
 * parameters for `GET /api/search`.
 */
export function parseSearchPageQuery(input: SearchPageQueryInput): SearchPageQueryResult {
  const fields: SearchPageQueryErrors = {};
  let parsed: ParsedSearchQuery | null = null;
  let before: SearchCursor | null = null;
  let limit = SEARCH_PAGE_DEFAULT_LIMIT;

  if (typeof input.q !== "string") {
    fields.q = "Enter a search query or filter.";
  } else {
    const queryResult = parseSearchQuery(input.q);
    if (!queryResult.ok) {
      fields.q = queryResult.message;
    } else {
      parsed = queryResult.value;
    }
  }

  if (input.before !== undefined && input.before !== null) {
    const parsedBefore = parseSearchCursor(input.before);
    if (parsedBefore === null) {
      fields.before = "Cursor must be a valid search cursor.";
    } else {
      before = parsedBefore;
    }
  }

  if (input.limit !== undefined && input.limit !== null) {
    const parsedLimit = parsePositiveSafeInteger(input.limit);
    if (parsedLimit === null) {
      fields.limit = "Limit must be a positive integer.";
    } else {
      limit = Math.min(parsedLimit, SEARCH_PAGE_MAX_LIMIT);
    }
  }

  if (Object.keys(fields).length > 0 || parsed === null) {
    return { ok: false, fields };
  }
  return { ok: true, values: { parsed, before, limit } };
}

interface TextWordToken {
  readonly lower: string;
  readonly start: number;
  readonly end: number;
}

function tokenizeWords(text: string): TextWordToken[] {
  const tokens: TextWordToken[] = [];
  for (const match of text.matchAll(WORD_TOKEN_PATTERN)) {
    const start = match.index;
    const raw = match[0];
    if (start !== undefined && raw.length > 0) {
      tokens.push({
        lower: raw.toLowerCase(),
        start,
        end: start + raw.length,
      });
    }
  }
  return tokens;
}

function mergeRanges(ranges: readonly SearchHighlightRange[]): SearchHighlightRange[] {
  if (ranges.length <= 1) {
    return [...ranges];
  }
  const sorted = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: SearchHighlightRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous === undefined || range.start > previous.end) {
      merged.push({ start: range.start, end: range.end });
    } else if (range.end > previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: range.end };
    }
  }
  return merged;
}

/**
 * Computes sorted, non-overlapping UTF-16 highlight ranges within `text` for
 * `terms`, matching SQLite FTS5 `unicode61` word/prefix/phrase semantics.
 */
export function computeHighlightRanges(
  text: string,
  terms: readonly SearchTerm[],
): SearchHighlightRange[] {
  if (text.length === 0 || terms.length === 0) {
    return [];
  }
  const textTokens = tokenizeWords(text);
  if (textTokens.length === 0) {
    return [];
  }

  const rawRanges: SearchHighlightRange[] = [];
  for (const term of terms) {
    const queryWords = tokenizeWords(term.value).map((token) => token.lower);
    if (queryWords.length === 0) {
      continue;
    }
    const allowPrefixOnLast =
      term.kind === "term" && characterLength(sanitizeFtsValue(term.value)) >= 2;
    const maxStart = textTokens.length - queryWords.length;
    for (let i = 0; i <= maxStart; i += 1) {
      let matched = true;
      for (let j = 0; j < queryWords.length; j += 1) {
        const candidate = textTokens[i + j]!.lower;
        const expected = queryWords[j]!;
        const isLast = j === queryWords.length - 1;
        if (isLast && allowPrefixOnLast) {
          if (!candidate.startsWith(expected)) {
            matched = false;
            break;
          }
        } else if (candidate !== expected) {
          matched = false;
          break;
        }
      }
      if (matched) {
        rawRanges.push({
          start: textTokens[i]!.start,
          end: textTokens[i + queryWords.length - 1]!.end,
        });
      }
    }
  }

  return mergeRanges(rawRanges);
}

/**
 * Builds plain-text excerpt and UTF-16 highlight ranges for one Message's body
 * and matched Attachment filenames. Long bodies are centered around the first
 * matched range so the user sees the matching context immediately.
 */
export function buildSearchMatchHighlights(
  body: string,
  attachments: readonly Pick<Attachment, "id" | "filename">[],
  terms: readonly SearchTerm[],
  maxLength: number = SEARCH_BODY_EXCERPT_LENGTH,
): SearchMatchHighlights {
  const normalizedBody = body.replace(/\s+/g, " ").trim();
  let bodyExcerpt = normalizedBody;
  let bodyRanges: SearchHighlightRange[] = [];

  if (normalizedBody.length > 0) {
    const fullRanges = computeHighlightRanges(normalizedBody, terms);
    if (normalizedBody.length <= maxLength) {
      bodyExcerpt = normalizedBody;
      bodyRanges = fullRanges;
    } else {
      const anchor = fullRanges[0]?.start ?? 0;
      let sliceStart = Math.max(0, anchor - Math.floor(maxLength / 3));
      let sliceEnd = Math.min(normalizedBody.length, sliceStart + maxLength);
      if (sliceEnd - sliceStart < maxLength) {
        sliceStart = Math.max(0, sliceEnd - maxLength);
      }
      // Snap window edges to word boundaries when possible without dropping the anchor.
      if (sliceStart > 0) {
        const nextSpace = normalizedBody.indexOf(" ", sliceStart);
        if (nextSpace !== -1 && nextSpace < anchor && nextSpace - sliceStart < 24) {
          sliceStart = nextSpace + 1;
        }
      }
      if (sliceEnd < normalizedBody.length) {
        const prevSpace = normalizedBody.lastIndexOf(" ", sliceEnd);
        if (prevSpace > sliceStart && sliceEnd - prevSpace < 24) {
          sliceEnd = prevSpace;
        }
      }

      const prefix = sliceStart > 0 ? "…" : "";
      const suffix = sliceEnd < normalizedBody.length ? "…" : "";
      bodyExcerpt = `${prefix}${normalizedBody.slice(sliceStart, sliceEnd)}${suffix}`;
      const offsetShift = prefix.length - sliceStart;
      bodyRanges = fullRanges
        .map((range) => ({
          start: Math.max(sliceStart, range.start) + offsetShift,
          end: Math.min(sliceEnd, range.end) + offsetShift,
        }))
        .filter((range) => range.start < range.end);
    }
  }

  const matchedAttachments: SearchAttachmentHighlight[] = [];
  for (const attachment of attachments) {
    const ranges = computeHighlightRanges(attachment.filename, terms);
    if (ranges.length > 0) {
      matchedAttachments.push({
        attachmentId: attachment.id,
        filename: attachment.filename,
        ranges,
      });
    }
  }

  return {
    bodyExcerpt,
    bodyRanges,
    attachments: matchedAttachments,
  };
}

/**
 * Splits `text` into plain and highlighted segments according to `ranges`.
 * Out-of-bounds or unsorted ranges are safely clamped/ignored so rendering
 * never crashes or drops text.
 */
export function splitTextWithHighlights(
  text: string,
  ranges: readonly SearchHighlightRange[],
): SearchHighlightSegment[] {
  if (text.length === 0) {
    return [];
  }
  if (ranges.length === 0) {
    return [{ text, highlighted: false }];
  }
  const segments: SearchHighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(text.length, range.start));
    const end = Math.max(start, Math.min(text.length, range.end));
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    if (end > start) {
      segments.push({ text: text.slice(start, end), highlighted: true });
    }
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}

export interface SearchFilterUpdate {
  /** Set a Channel slug filter, clear it with `null`, or omit to leave unchanged. */
  readonly channelSlug?: string | null;
  /** Set an author Handle filter, clear it with `null`, or omit to leave unchanged. */
  readonly fromHandle?: string | null;
  /** Toggle `has:attachment`, or omit to leave unchanged. */
  readonly hasAttachment?: boolean;
}

/**
 * Updates inline filter tokens in a raw Search query string while preserving
 * all remaining free-text terms and quoted phrases, used by the `/search` UI
 * filter controls.
 */
export function updateSearchQueryFilter(raw: string, update: SearchFilterUpdate): string {
  const existing = parseSearchQuery(raw);
  let nextChannel = existing.ok ? existing.value.filters.channelSlug : null;
  let nextFrom = existing.ok ? existing.value.filters.fromHandle : null;
  let nextHasAttachment = existing.ok ? existing.value.filters.hasAttachment : false;

  if (update.channelSlug !== undefined) {
    nextChannel =
      update.channelSlug === null || update.channelSlug.trim().length === 0
        ? null
        : update.channelSlug.trim().replace(/^#/, "").toLowerCase();
  }
  if (update.fromHandle !== undefined) {
    nextFrom =
      update.fromHandle === null || update.fromHandle.trim().length === 0
        ? null
        : update.fromHandle.trim().replace(/^@/, "").toLowerCase();
  }
  if (update.hasAttachment !== undefined) {
    nextHasAttachment = update.hasAttachment;
  }

  // Extract non-filter segments verbatim from raw (preserving quotes).
  const preserved: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index]!)) {
      index += 1;
    }
    if (index >= raw.length) {
      break;
    }
    if (raw[index] === '"') {
      const start = index;
      index += 1;
      while (index < raw.length && raw[index] !== '"') {
        index += 1;
      }
      if (index < raw.length && raw[index] === '"') {
        index += 1;
      }
      preserved.push(raw.slice(start, index));
      continue;
    }
    const start = index;
    while (index < raw.length && !/\s/.test(raw[index]!)) {
      index += 1;
    }
    const token = raw.slice(start, index);
    const lower = token.toLowerCase();
    if (
      (lower.startsWith("in:") && lower.slice(3).replace(/^#/, "").length > 0) ||
      (lower.startsWith("from:") && lower.slice(5).replace(/^@/, "").length > 0) ||
      lower === "has:attachment"
    ) {
      continue;
    }
    preserved.push(token);
  }

  const parts: string[] = [];
  if (nextChannel !== null) {
    parts.push(`in:#${nextChannel}`);
  }
  if (nextFrom !== null) {
    parts.push(`from:@${nextFrom}`);
  }
  if (nextHasAttachment) {
    parts.push("has:attachment");
  }
  parts.push(...preserved);
  return parts.join(" ");
}
