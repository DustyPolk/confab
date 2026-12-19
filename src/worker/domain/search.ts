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
 *   DMs (via `dm_conversations`) are visible, with zero Admin override;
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
  const params: DomainSqlValue[] = [];
  const fromClause =
    input.ftsQuery !== null
      ? `FROM message_search_fts
         JOIN messages m ON m.id = message_search_fts.message_id
         JOIN conversations c ON c.id = m.conversation_id`
      : `FROM messages m
         JOIN conversations c ON c.id = m.conversation_id`;

  // ADR-0003: joined Channels and DMs the caller takes part in, with no Admin
  // override. A Member belongs to few Conversations, so SQLite builds this
  // list once per query.
  const readableConversations = `(
    SELECT jc.conversation_id
      FROM channel_members jc
      JOIN channels jch ON jch.conversation_id = jc.conversation_id
     WHERE jc.user_id = ?
    UNION ALL
    SELECT conversation_id FROM dm_conversations WHERE user_low_id = ? OR user_high_id = ?)`;
  const readableParams = [input.actingUserId, input.actingUserId, input.actingUserId];

  const whereClauses: string[] = [];
  if (input.ftsQuery !== null) {
    whereClauses.push("message_search_fts MATCH ?");
    params.push(input.ftsQuery);
    // Drops matches in unreadable Conversations on the index row, before the
    // per-row Message lookup. FTS5 still walks every match of the query.
    whereClauses.push(`message_search_fts.conversation_id IN ${readableConversations}`);
    params.push(...readableParams);
  }
  // The access rule itself. Without a text query it also lets SQLite reach
  // Messages through a Conversation-keyed index, so unreadable Messages are
  // never visited.
  whereClauses.push(`m.conversation_id IN ${readableConversations}`);
  params.push(...readableParams);
  whereClauses.push("m.deleted_at IS NULL");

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
  }

  params.push(input.limit + 1);

  const query = `SELECT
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
    ${fromClause}
    LEFT JOIN channels ch ON ch.conversation_id = c.id
    LEFT JOIN dm_conversations d ON d.conversation_id = c.id
    WHERE ${whereClauses.join(" AND ")}
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ?`;

  return sql.exec<SearchPageRow>(query, ...params).toArray();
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
