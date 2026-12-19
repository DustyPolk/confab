/**
 * Full-text Message search reads against the Workspace DO SQLite FTS5 index
 * (ADR-0006) with strict ADR-0003 Conversation-membership filtering.
 *
 * Every query enforces:
 * - active Membership (inactive Users fail closed with `forbidden` before
 *   consuming rate-limit budget);
 * - per-Member `search` rate limiting via the Abuse-Control module;
 * - Conversation access filtering strictly inside SQL *before* cursor
 *   pagination: only joined Channels (via `channel_members`) and participating
 *   DMs (via `dm_conversations`) are visible, with zero Admin override. The
 *   FTS5 query names only those Conversations (Migration 18), so a page never
 *   visits a match the caller cannot read;
 * - zero existence leakage: unknown or unjoined `in:#slug`, unknown
 *   `from:@handle`, and conflicting filters return `200` with `results: []`
 *   and `nextCursor: null`;
 * - newest-first ordering by `(created_at DESC, id DESC)` with stable
 *   `(createdAt, messageId)` cursor pagination;
 * - canonical viewer-specific `Message` DTOs, Conversation/Thread context
 *   (including `rootSequence` for Replies), and plain-text highlight ranges
 *   (never raw HTML).
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  ChannelSummary,
  DirectMessageSummary,
  MentionConversationContext,
  MessageAuthor,
  SearchResultItem,
  SearchThreadContext,
} from "../../shared/api";
import { mentionRootExcerpt } from "../../shared/mentions";
import {
  buildSearchMatchHighlights,
  formatSearchCursor,
  type ParsedSearchQuery,
  type SearchCursor,
} from "../../shared/search";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import { MESSAGE_SELECT, toMessages, type MessageRow } from "./messages";
import { consumeRateLimit, searchRateLimitBucket } from "./rate-limit";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage, DomainSqlValue } from "./sql-storage";

export interface SearchMessagesInput {
  readonly actingUserId: string;
  readonly parsed: ParsedSearchQuery;
  readonly before: SearchCursor | null;
  readonly limit: number;
}

export type SearchMessagesResult =
  | {
      readonly status: "ok";
      readonly query: string;
      readonly results: SearchResultItem[];
      readonly nextCursor: string | null;
    }
  | { readonly status: "forbidden" }
  | { readonly status: "rate_limited"; readonly retryAfterSeconds: number };

type SearchPageRow = {
  search_key: number;
  message_id: string;
  created_at: string;
  conversation_id: string;
  conversation_kind: string;
  root_message_id: string | null;
  channel_slug: string | null;
  channel_visibility: string | null;
  channel_is_general: number | null;
  channel_topic: string | null;
  dm_user_low_id: string | null;
  dm_user_high_id: string | null;
};

type CounterpartRow = {
  id: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

type ThreadRootRow = {
  id: string;
  sequence: number;
  body: string;
  deleted_at: string | null;
  author_id: string;
  author_handle: string;
  author_display_name: string;
  author_avatar_id: string | null;
};

function toAuthor(row: CounterpartRow): MessageAuthor {
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
  };
}

function resolveAuthorIdByHandle(sql: DomainSqlStorage, handle: string): string | null {
  const row = sql
    .exec<{ id: string }>("SELECT id FROM users WHERE handle = ? LIMIT 1", handle)
    .toArray()[0];
  return row?.id ?? null;
}

// Search keys (Migration 18): key = (SEARCH_KEY_CEILING_MS - created_at in
// Unix ms) * SEARCH_KEY_SLOTS + slot, so ascending key order is newest first
// and every Message created in one millisecond shares one block of keys.
const SEARCH_KEY_CEILING_MS = 3_776_860_055_551;
const SEARCH_KEY_FLOOR_MS = 1_577_836_800_000;
const SEARCH_KEY_SLOTS = 4096;

// ADR-0003: joined Channels and DMs the caller takes part in, with no Admin
// override.
const READABLE_CONVERSATIONS = `
    SELECT jc.conversation_id
      FROM channel_members jc
      JOIN channels jch ON jch.conversation_id = jc.conversation_id
     WHERE jc.user_id = ?
    UNION ALL
    SELECT conversation_id FROM dm_conversations WHERE user_low_id = ? OR user_high_id = ?`;

/** The first search key of a canonical `created_at` instant, or null if the cursor is not one. */
function firstSearchKeyAt(createdAt: string): number | null {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms) || ms < SEARCH_KEY_FLOOR_MS || ms > SEARCH_KEY_CEILING_MS) {
    return null;
  }
  if (new Date(ms).toISOString() !== createdAt) {
    return null;
  }
  return (SEARCH_KEY_CEILING_MS - ms) * SEARCH_KEY_SLOTS;
}

/**
 * The index tokens of the caller's readable Conversations, narrowed to one
 * Channel for `in:`. Migration 18 indexes each Conversation as
 * `'c' || hex(conversation_id)`.
 */
function readableConversationTokens(
  sql: DomainSqlStorage,
  actingUserId: string,
  channelSlug: string | null,
): string[] {
  const params: DomainSqlValue[] = [actingUserId, actingUserId, actingUserId];
  let query = `SELECT 'c' || hex(r.conversation_id) AS token FROM (${READABLE_CONVERSATIONS}) r`;
  if (channelSlug !== null) {
    query += " JOIN channels ch ON ch.conversation_id = r.conversation_id WHERE ch.slug = ?";
    params.push(channelSlug);
  }
  return sql
    .exec<{ token: string }>(query, ...params)
    .toArray()
    .map((row) => row.token);
}

/**
 * Reads one Search page, newest first by `(created_at DESC, id DESC)`.
 *
 * The FTS5 query names the caller's Conversations, so FTS5 only visits
 * readable matches, and returns them in search key order, so SQLite stops
 * after `limit + 1` rows. Key order is `created_at` order except among
 * Messages created in the same millisecond; when another Message shares the
 * last row's millisecond, the page is read again over that millisecond and
 * everything newer, sorted exactly.
 */
function readSearchPage(
  sql: DomainSqlStorage,
  input: {
    readonly actingUserId: string;
    readonly ftsQuery: string | null;
    readonly channelSlug: string | null;
    readonly authorId: string | null;
    readonly hasAttachment: boolean;
    readonly before: SearchCursor | null;
    readonly limit: number;
  },
): SearchPageRow[] {
  const tokens = readableConversationTokens(sql, input.actingUserId, input.channelSlug);
  if (tokens.length === 0) {
    return [];
  }
  const conversationMatch = `conversation : (${tokens.join(" OR ")})`;
  const match =
    input.ftsQuery === null
      ? conversationMatch
      : `${conversationMatch} AND {body attachment_names} : (${input.ftsQuery})`;

  const whereClauses = [
    "message_search_index MATCH ?",
    // The access rule itself, checked again on the Message row.
    `m.conversation_id IN (${READABLE_CONVERSATIONS})`,
    "m.deleted_at IS NULL",
  ];
  const params: DomainSqlValue[] = [match, input.actingUserId, input.actingUserId, input.actingUserId];
  if (input.channelSlug !== null) {
    whereClauses.push("ch.slug = ?");
    params.push(input.channelSlug);
  }
  if (input.authorId !== null) {
    whereClauses.push("m.author_id = ?");
    params.push(input.authorId);
  }
  if (input.hasAttachment) {
    whereClauses.push(
      "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.status = 'attached')",
    );
  }
  if (input.before !== null) {
    whereClauses.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    params.push(input.before.createdAt, input.before.createdAt, input.before.messageId);
    const firstKey = firstSearchKeyAt(input.before.createdAt);
    if (firstKey !== null) {
      whereClauses.push("f.rowid >= ?");
      params.push(firstKey);
    }
  }

  const select = `SELECT
      f.rowid AS search_key,
      m.id AS message_id,
      m.created_at AS created_at,
      m.conversation_id AS conversation_id,
      c.kind AS conversation_kind,
      m.root_message_id AS root_message_id,
      ch.slug AS channel_slug,
      ch.visibility AS channel_visibility,
      ch.is_general AS channel_is_general,
      ch.topic AS channel_topic,
      d.user_low_id AS dm_user_low_id,
      d.user_high_id AS dm_user_high_id
    FROM message_search_index f
    JOIN messages m ON m.search_key = f.rowid
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN channels ch ON ch.conversation_id = c.id
    LEFT JOIN dm_conversations d ON d.conversation_id = c.id
    WHERE ${whereClauses.join(" AND ")}`;

  const rows = sql
    .exec<SearchPageRow>(
      `SELECT * FROM (${select} ORDER BY f.rowid ASC LIMIT ?)
        ORDER BY created_at DESC, message_id DESC`,
      ...params,
      input.limit + 1,
    )
    .toArray();
  if (rows.length <= input.limit) {
    return rows;
  }

  const lastKey = Math.max(...rows.map((row) => Number(row.search_key)));
  const lastKeyOfMillisecond =
    Math.floor(lastKey / SEARCH_KEY_SLOTS) * SEARCH_KEY_SLOTS + SEARCH_KEY_SLOTS - 1;
  const sharesMillisecond = sql
    .exec<{ found: number }>(
      "SELECT 1 AS found FROM messages WHERE search_key > ? AND search_key <= ? LIMIT 1",
      lastKey,
      lastKeyOfMillisecond,
    )
    .toArray();
  if (sharesMillisecond.length === 0) {
    return rows;
  }
  return sql
    .exec<SearchPageRow>(
      `${select} AND f.rowid <= ?
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ?`,
      ...params,
      lastKeyOfMillisecond,
      input.limit + 1,
    )
    .toArray();
}

function readMessageRows(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, MessageRow> {
  const rows = new Map<string, MessageRow>();
  for (const row of queryInBatches<MessageRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `${MESSAGE_SELECT} WHERE m.id IN (${placeholders})`,
    params: batch,
  }))) {
    rows.set(row.id, row);
  }
  return rows;
}

function readThreadRootRows(
  sql: DomainSqlStorage,
  rootMessageIds: readonly string[],
): Map<string, ThreadRootRow> {
  const rows = new Map<string, ThreadRootRow>();
  for (const row of queryInBatches<ThreadRootRow, string>(
    sql,
    rootMessageIds,
    (placeholders, batch) => ({
      query: `SELECT
         m.id AS id,
         m.sequence AS sequence,
         m.body AS body,
         m.deleted_at AS deleted_at,
         m.author_id AS author_id,
         u.handle AS author_handle,
         u.display_name AS author_display_name,
         u.avatar_id AS author_avatar_id
       FROM messages m
       JOIN users u ON u.id = m.author_id
      WHERE m.id IN (${placeholders})`,
      params: batch,
    }),
  )) {
    rows.set(row.id, row);
  }
  return rows;
}

function readCounterparts(
  sql: DomainSqlStorage,
  userIds: readonly string[],
): Map<string, CounterpartRow> {
  const rows = new Map<string, CounterpartRow>();
  for (const row of queryInBatches<CounterpartRow, string>(sql, userIds, (placeholders, batch) => ({
    query: `SELECT id, handle, display_name, avatar_id FROM users WHERE id IN (${placeholders})`,
    params: batch,
  }))) {
    rows.set(row.id, row);
  }
  return rows;
}

function buildConversationContext(
  row: SearchPageRow,
  actingUserId: string,
  counterparts: ReadonlyMap<string, CounterpartRow>,
): MentionConversationContext | null {
  if (row.conversation_kind === "channel") {
    if (
      row.channel_slug === null ||
      (row.channel_visibility !== "public" && row.channel_visibility !== "private")
    ) {
      return null;
    }
    const channel: ChannelSummary = {
      id: row.conversation_id,
      slug: row.channel_slug,
      visibility: row.channel_visibility,
      isGeneral: Number(row.channel_is_general) === 1,
      joined: true,
      topic: row.channel_topic ?? null,
    };
    return { id: row.conversation_id, kind: "channel", channel, dm: null };
  }
  if (row.conversation_kind === "dm") {
    const counterpartId =
      row.dm_user_low_id === actingUserId ? row.dm_user_high_id : row.dm_user_low_id;
    if (counterpartId === null || counterpartId === actingUserId) {
      return null;
    }
    const counterpart = counterparts.get(counterpartId);
    if (counterpart === undefined) {
      return null;
    }
    const dm: DirectMessageSummary = { counterpart: toAuthor(counterpart) };
    return { id: row.conversation_id, kind: "dm", channel: null, dm };
  }
  return null;
}

function buildThreadContext(
  rootMessageId: string,
  roots: ReadonlyMap<string, ThreadRootRow>,
): SearchThreadContext | null {
  const root = roots.get(rootMessageId);
  if (root === undefined) {
    return null;
  }
  return {
    rootMessageId: root.id,
    rootSequence: Number(root.sequence),
    rootAuthor: {
      id: root.author_id,
      handle: root.author_handle,
      displayName: root.author_display_name,
      avatar: deriveAvatar(root.author_handle, root.author_display_name, root.author_avatar_id),
    },
    rootExcerpt: mentionRootExcerpt(root.body),
    rootDeleted: root.deleted_at !== null,
  };
}

/**
 * Executes one rate-limited, ADR-0003-scoped Search page newest-first inside
 * the Workspace DO transaction.
 */
export function searchMessages(
  sql: DomainSqlStorage,
  input: SearchMessagesInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): SearchMessagesResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }

  const rate = consumeRateLimit(
    sql,
    {
      bucket: searchRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const { filters, terms, ftsQuery, raw } = input.parsed;
  if (filters.conflicting) {
    return { status: "ok", query: raw, results: [], nextCursor: null };
  }

  let authorId: string | null = null;
  if (filters.fromHandle !== null) {
    authorId = resolveAuthorIdByHandle(sql, filters.fromHandle);
    if (authorId === null) {
      return { status: "ok", query: raw, results: [], nextCursor: null };
    }
  }

  const rows = readSearchPage(sql, {
    actingUserId: input.actingUserId,
    ftsQuery,
    channelSlug: filters.channelSlug,
    authorId,
    hasAttachment: filters.hasAttachment,
    before: input.before,
    limit: input.limit,
  });

  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow !== undefined
      ? formatSearchCursor({
          createdAt: lastRow.created_at,
          messageId: lastRow.message_id,
        })
      : null;

  if (pageRows.length === 0) {
    return { status: "ok", query: raw, results: [], nextCursor };
  }

  const messageRows = readMessageRows(
    sql,
    pageRows.map((row) => row.message_id),
  );
  const orderedMessageRows: MessageRow[] = [];
  const orderedPageRows: SearchPageRow[] = [];
  for (const row of pageRows) {
    const messageRow = messageRows.get(row.message_id);
    if (messageRow !== undefined) {
      orderedMessageRows.push(messageRow);
      orderedPageRows.push(row);
    }
  }
  const messages = toMessages(sql, orderedMessageRows, input.actingUserId);
  if (messages.length !== orderedPageRows.length) {
    throw new Error("Search page Messages could not be resolved consistently.");
  }

  const rootIds = orderedPageRows.flatMap((row) =>
    row.root_message_id === null ? [] : [row.root_message_id],
  );
  const roots = readThreadRootRows(sql, rootIds);
  const counterpartIds = orderedPageRows.flatMap((row) => {
    if (row.conversation_kind !== "dm") {
      return [];
    }
    const counterpartId =
      row.dm_user_low_id === input.actingUserId ? row.dm_user_high_id : row.dm_user_low_id;
    return counterpartId === null ? [] : [counterpartId];
  });
  const counterparts = readCounterparts(sql, counterpartIds);

  const results: SearchResultItem[] = [];
  for (let index = 0; index < orderedPageRows.length; index += 1) {
    const row = orderedPageRows[index]!;
    const message = messages[index]!;
    const conversation = buildConversationContext(row, input.actingUserId, counterparts);
    if (conversation === null) {
      continue;
    }
    const thread =
      row.root_message_id === null ? null : buildThreadContext(row.root_message_id, roots);
    if (row.root_message_id !== null && thread === null) {
      continue;
    }
    const highlights = buildSearchMatchHighlights(message.body, message.attachments, terms);
    results.push({
      messageId: message.id,
      conversation,
      thread,
      message,
      highlights,
    });
  }

  return { status: "ok", query: raw, results, nextCursor };
}
