/**
 * Full-text Message search reads against the Workspace DO SQLite FTS5 index
 * (ADR-0006) with strict ADR-0003 Conversation-membership filtering.
 *
 * Every query enforces:
 * - active Membership (inactive Users fail closed with `forbidden` before
 *   consuming rate-limit budget);
 * - `rebuilding` while Migration 18's index rebuild is unfinished, before
 *   consuming rate-limit budget, since the index is still incomplete;
 * - per-Member `search` rate limiting via the Abuse-Control module;
 * - Conversation access filtering strictly inside SQL *before* cursor
 *   pagination: only joined Channels (via `channel_members`) and participating
 *   DMs (via `dm_conversations`) are visible, with zero Admin override. The
 *   SQL access check filters every row, whatever route reached it, before it
 *   can count toward a page or its cursor. Routes that do not name the
 *   caller's Conversations in the FTS5 query (see `SearchRouting`) do visit
 *   matches the caller cannot read, so their cost, never their results, grows
 *   with hidden matches, as every Search did before Migration 18;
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
  DirectMessageSummary,
  MentionConversationContext,
  MessageAuthor,
  SearchResultItem,
  SearchThreadContext,
} from "../../shared/api";
import {
  channelSummaryColumns,
  joinedChannelSummary,
  type OptionalChannelSummaryColumns,
} from "./channel-summary";
import { mentionRootExcerpt } from "../../shared/mentions";
import {
  buildSearchMatchHighlights,
  formatSearchCursor,
  type ParsedSearchQuery,
  type SearchCursor,
} from "../../shared/search";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import { SEARCH_KEY_CEILING_MS, SEARCH_KEY_SLOTS } from "../migrations";
import { MESSAGE_SELECT, toMessages, type MessageRow } from "./messages";
import { isSearchIndexRebuilding } from "./search-index";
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
  | { readonly status: "rebuilding" }
  | { readonly status: "rate_limited"; readonly retryAfterSeconds: number };

type SearchPageRow = {
  /** NULL only for a Message in `search_unindexed_messages`. */
  search_key: number | null;
  message_id: string;
  created_at: string;
  conversation_id: string;
  conversation_kind: string;
  root_message_id: string | null;
  dm_user_low_id: string | null;
  dm_user_high_id: string | null;
} & OptionalChannelSummaryColumns;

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

// ADR-0003: joined Channels and DMs the caller takes part in, with no Admin
// override.
const READABLE_CONVERSATIONS = `
    SELECT jc.conversation_id
      FROM channel_members jc
      JOIN channels jch ON jch.conversation_id = jc.conversation_id
     WHERE jc.user_id = ?
    UNION ALL
    SELECT conversation_id FROM dm_conversations WHERE user_low_id = ? OR user_high_id = ?`;

/**
 * How a text Search reaches its matches. Naming the caller's Conversations in
 * the FTS5 query makes FTS5 skip every match the caller cannot read, but FTS5
 * loads one doclist per named Conversation (about 10 µs each) and parses an
 * N-way OR in quadratic time: about 17 ms for 2,048 Conversations and 2.8 s
 * for 50,000. Leaving them out costs one row per match newer than the page,
 * readable or not (about 0.25 µs each), and never visits more rows than the
 * query before Migration 18, which visited every match.
 */
export interface SearchRouting {
  /** Up to this many readable Conversations, the query always names them. */
  readonly alwaysNameUpTo: number;
  /** Above this many, it never names them. */
  readonly neverNameAbove: number;
  /**
   * Between the two, Search first reads this many matches per readable
   * Conversation without naming them, and names them only if those matches
   * did not fill the page. By then it has spent about what naming them costs,
   * so neither choice can cost much more than the other would have.
   */
  readonly probeMatchesPerConversation: number;
  /**
   * A Search with no text reads Messages through the author or Attachment
   * index when its `from:` author has fewer readable Messages, or the
   * Workspace fewer attached files, than this; each is then a short sorted
   * read, as before Migration 18.
   */
  readonly sparseFilterBelow: number;
  /**
   * Otherwise it walks the readable index entries newest first, which fills a
   * page at once when the filters are dense, in steps that start at a
   * sixteenth of this many and double. After this many entries it falls back
   * to the Messages query, so a dense filter whose readable Messages are all
   * old costs at most this much more than before.
   */
  readonly filterProbeEntries: number;
}

/**
 * Measured with `searchMessages` end to end in node:sqlite, a 50-result page
 * of "status", N readable Conversations, and one unjoined Channel whose
 * matches are all newer than the readable ones (December 2026):
 *
 *   hidden matches   N=256    N=257   N=512   N=1024  N=2048
 *   300,000          23 ms    76 ms   78 ms   79 ms   80 ms
 *    49,200          12 ms    14 ms   14 ms   14 ms
 *         0           1 ms     1 ms    1 ms    1 ms
 *
 * Naming up to 1,024 removes the step at 257 for 300,000 hidden matches
 * (23, 33, and 51 ms at 257, 512, and 1,024) but costs 2.7 times more when
 * the hidden matches just outrun the probe (18 against 7 ms at 512 with
 * 24,600, 37 against 14 ms at 1,024 with 49,200), and leaves the same step at
 * 1,025. Naming 2,048 already costs more than walking 300,000 matches (83
 * against 80 ms). So the step stays at 256, where the walk costs at most what
 * the query cost before Migration 18 (107 ms at 300,000).
 *
 * How long an unnamed walk takes depends on how many matches the caller
 * cannot read, so timing can hint at hidden matches; every Search before
 * Migration 18 behaved the same way, and results never do.
 */
export const SEARCH_ROUTING: SearchRouting = {
  alwaysNameUpTo: 4,
  neverNameAbove: 256,
  probeMatchesPerConversation: 48,
  sparseFilterBelow: 2048,
  filterProbeEntries: 16_384,
};

/**
 * The first search key of a canonical `created_at` instant inside the key
 * range, or null (no key bound) for any other cursor. Out-of-range Messages
 * share the block at the nearest end, so skipping no keys stays correct.
 */
function firstSearchKeyAt(createdAt: string): number | null {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms) || ms < 0 || ms > SEARCH_KEY_CEILING_MS) {
    return null;
  }
  if (new Date(ms).toISOString() !== createdAt) {
    return null;
  }
  return (SEARCH_KEY_CEILING_MS - ms) * SEARCH_KEY_SLOTS;
}

/**
 * How many Conversations the caller can read, narrowed to one Channel for
 * `in:`, counting no further than `max + 1`.
 */
function countReadableConversations(
  sql: DomainSqlStorage,
  actingUserId: string,
  channelSlug: string | null,
  max: number,
): number {
  const { query, params } = readableConversationQuery(actingUserId, channelSlug);
  return Number(
    sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM (${query} LIMIT ?)`, ...params, max + 1)
      .one().n,
  );
}

/**
 * The FTS5 clause naming the caller's readable Conversations (narrowed to one
 * Channel for `in:`). Migration 18 indexes each Conversation as one token,
 * `'c' || hex(conversation_id)`.
 */
function namedConversationsMatch(
  sql: DomainSqlStorage,
  actingUserId: string,
  channelSlug: string | null,
): string {
  const { query, params } = readableConversationQuery(actingUserId, channelSlug);
  const tokens = sql
    .exec<{ token: string }>(`SELECT 'c' || hex(conversation_id) AS token FROM (${query})`, ...params)
    .toArray()
    .map((row) => row.token);
  return `conversation : (${tokens.join(" OR ")})`;
}

/**
 * The name to filter by for `in:`: the given one, or the current name of the last Channel
 * that had it. Like links with an old name, that works only for Channels the caller can read.
 */
function currentSlugFor(sql: DomainSqlStorage, actingUserId: string, slug: string): string {
  if (countReadableConversations(sql, actingUserId, slug, 1) > 0) {
    return slug;
  }
  const renamed = sql
    .exec<{ slug: string }>(
      `SELECT ch.slug AS slug
         FROM channel_previous_slugs p
         JOIN channels ch ON ch.conversation_id = p.conversation_id
        WHERE p.slug = ? AND p.conversation_id IN (${READABLE_CONVERSATIONS})
        ORDER BY p.until DESC
        LIMIT 1`,
      slug,
      actingUserId,
      actingUserId,
      actingUserId,
    )
    .toArray()[0];
  return renamed?.slug ?? slug;
}

function readableConversationQuery(
  actingUserId: string,
  channelSlug: string | null,
): { readonly query: string; readonly params: DomainSqlValue[] } {
  const params: DomainSqlValue[] = [actingUserId, actingUserId, actingUserId];
  let query = `SELECT r.conversation_id FROM (${READABLE_CONVERSATIONS}) r`;
  if (channelSlug !== null) {
    query += " JOIN channels ch ON ch.conversation_id = r.conversation_id WHERE ch.slug = ?";
    params.push(channelSlug);
  }
  return { query, params };
}

/** The page's access rule, filters, and cursor, as SQL over `m` (messages) and `ch` (channels). */
interface PageScope {
  readonly clauses: readonly string[];
  readonly params: readonly DomainSqlValue[];
  /** The first search key the cursor allows, or null to start at the newest. */
  readonly fromKey: number | null;
}

function pageScope(input: SearchPageInput): PageScope {
  const clauses = [
    // The access rule itself, checked on every Message row whatever reached it.
    `m.conversation_id IN (${READABLE_CONVERSATIONS})`,
    "m.deleted_at IS NULL",
  ];
  const params: DomainSqlValue[] = [input.actingUserId, input.actingUserId, input.actingUserId];
  if (input.channelSlug !== null) {
    clauses.push("ch.slug = ?");
    params.push(input.channelSlug);
  }
  if (input.authorId !== null) {
    clauses.push("m.author_id = ?");
    params.push(input.authorId);
  }
  if (input.hasAttachment) {
    clauses.push(
      "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.status = 'attached')",
    );
  }
  let fromKey: number | null = null;
  if (input.before !== null) {
    clauses.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    params.push(input.before.createdAt, input.before.createdAt, input.before.messageId);
    fromKey = firstSearchKeyAt(input.before.createdAt);
  }
  return { clauses, params, fromKey };
}

/**
 * Page rows from index entries `from` (aliased `f`, whose search key is
 * `key`). CROSS JOIN keeps the index entries as the outer loop: left to
 * itself, SQLite may instead walk every readable Message by Conversation.
 */
function pageSelect(from: string, key: string, clauses: readonly string[]): string {
  return `SELECT
      ${key} AS search_key,
      m.id AS message_id,
      m.created_at AS created_at,
      m.conversation_id AS conversation_id,
      c.kind AS conversation_kind,
      m.root_message_id AS root_message_id,
      ${channelSummaryColumns("ch")},
      d.user_low_id AS dm_user_low_id,
      d.user_high_id AS dm_user_high_id
    FROM ${from}
    CROSS JOIN messages m ON m.search_key = ${key}
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN channels ch ON ch.conversation_id = c.id
    LEFT JOIN dm_conversations d ON d.conversation_id = c.id
    WHERE ${clauses.join(" AND ")}`;
}

/** The first `limit` rows in scope among the matches of `match`, in search key order. */
function readInKeyOrder(
  sql: DomainSqlStorage,
  match: string,
  scope: PageScope,
  fromKey: number | null,
  limit: number,
): SearchPageRow[] {
  const clauses = ["message_search_index MATCH ?", ...scope.clauses];
  const params: DomainSqlValue[] = [match, ...scope.params];
  if (fromKey !== null) {
    clauses.push("f.rowid >= ?");
    params.push(fromKey);
  }
  return sql
    .exec<SearchPageRow>(
      `${pageSelect("message_search_index f", "f.rowid", clauses)} ORDER BY f.rowid LIMIT ?`,
      ...params,
      limit,
    )
    .toArray();
}

/**
 * Like `readInKeyOrder`, but reads only the first `probeSize` matches of
 * `match` from the cursor on. `lastKey` is the last of those matches when
 * there were `probeSize` of them, and null when they were all of them.
 */
function probeInKeyOrder(
  sql: DomainSqlStorage,
  match: string,
  scope: PageScope,
  probeSize: number,
  limit: number,
): { readonly rows: SearchPageRow[]; readonly lastKey: number | null } {
  const params: DomainSqlValue[] = [match];
  let range = "";
  if (scope.fromKey !== null) {
    range = " AND rowid >= ?";
    params.push(scope.fromKey);
  }
  // The summary row keeps the probe's size when no probed match is in scope.
  const rows = sql
    .exec<SearchPageRow & { probed: number; last_key: number | null }>(
      `WITH probe AS MATERIALIZED (
         SELECT rowid AS search_key FROM message_search_index
          WHERE message_search_index MATCH ?${range}
          ORDER BY rowid LIMIT ?
       )
       SELECT seen.probed, seen.last_key, page.*
         FROM (SELECT count(*) AS probed, max(search_key) AS last_key FROM probe) seen
         LEFT JOIN (${pageSelect("probe f", "f.search_key", scope.clauses)}
                    ORDER BY f.search_key LIMIT ?) page ON 1`,
      ...params,
      probeSize,
      ...scope.params,
      limit,
    )
    .toArray();
  const summary = rows[0]!;
  return {
    rows: rows.filter((row) => row.message_id !== null),
    lastKey: Number(summary.probed) < probeSize ? null : Number(summary.last_key),
  };
}

/** Newest first by `(created_at DESC, id DESC)`; both are ASCII, so code unit order is SQLite's. */
function newestFirst(left: SearchPageRow, right: SearchPageRow): number {
  if (left.created_at !== right.created_at) return left.created_at < right.created_at ? 1 : -1;
  if (left.message_id !== right.message_id) return left.message_id < right.message_id ? 1 : -1;
  return 0;
}

/**
 * Orders the first `limit` rows in key order (or fewer, if that is all of
 * them) by `(created_at DESC, id DESC)`. Key order is `created_at` order
 * except among Messages created in the same millisecond; when another Message
 * shares the last row's millisecond, the page is read again over that
 * millisecond and everything newer, sorted exactly.
 */
function inCreatedOrder(
  sql: DomainSqlStorage,
  rows: SearchPageRow[],
  limit: number,
  match: string,
  scope: PageScope,
): SearchPageRow[] {
  if (rows.length < limit) {
    return rows.sort(newestFirst);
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
    return rows.sort(newestFirst);
  }
  const clauses = ["message_search_index MATCH ?", ...scope.clauses, "f.rowid <= ?"];
  const params: DomainSqlValue[] = [match, ...scope.params, lastKeyOfMillisecond];
  if (scope.fromKey !== null) {
    clauses.push("f.rowid >= ?");
    params.push(scope.fromKey);
  }
  return sql
    .exec<SearchPageRow>(
      `${pageSelect("message_search_index f", "f.rowid", clauses)}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ?`,
      ...params,
      limit,
    )
    .toArray();
}

/**
 * Reads a page from Messages without the search index. With no `driver` it is
 * the page query before Migration 18, planned by SQLite. With one, CROSS JOIN
 * makes SQLite start from that filter's own rows: the author's Messages in
 * each readable Conversation, the attached files, or the Messages that have
 * no search key, then sort them.
 */
function readFromMessages(
  sql: DomainSqlStorage,
  input: SearchPageInput,
  scope: PageScope,
  limit: number,
  driver: "author" | "attachment" | "unindexed" | null,
): SearchPageRow[] {
  let from = "messages m";
  const params: DomainSqlValue[] = [];
  if (driver === "author") {
    from = `(${READABLE_CONVERSATIONS}) r
       CROSS JOIN messages m ON m.conversation_id = r.conversation_id AND m.author_id = ?`;
    params.push(input.actingUserId, input.actingUserId, input.actingUserId, input.authorId);
  } else if (driver === "attachment") {
    from = `(SELECT DISTINCT message_id FROM attachments WHERE status = 'attached') a
       CROSS JOIN messages m ON m.id = a.message_id`;
  } else if (driver === "unindexed") {
    from = `search_unindexed_messages u
       CROSS JOIN messages m ON m.id = u.message_id AND m.search_key IS NULL`;
  }
  return sql
    .exec<SearchPageRow>(
      `SELECT
         m.search_key AS search_key,
         m.id AS message_id,
         m.created_at AS created_at,
         m.conversation_id AS conversation_id,
         c.kind AS conversation_kind,
         m.root_message_id AS root_message_id,
         ${channelSummaryColumns("ch")},
         d.user_low_id AS dm_user_low_id,
         d.user_high_id AS dm_user_high_id
       FROM ${from}
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN channels ch ON ch.conversation_id = c.id
       LEFT JOIN dm_conversations d ON d.conversation_id = c.id
       WHERE ${scope.clauses.join(" AND ")}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
      ...params,
      ...scope.params,
      limit,
    )
    .toArray();
}

/**
 * Which filter of a Search with no text is sparse enough to read Messages
 * through its own index, if any: the `from:` author's readable Messages, or
 * the Workspace's attached files, counted up to `below`.
 */
function sparseFilter(
  sql: DomainSqlStorage,
  input: SearchPageInput,
  below: number,
): "author" | "attachment" | null {
  if (input.authorId !== null) {
    const { n } = sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM (
           SELECT 1 FROM messages
            WHERE conversation_id IN (${READABLE_CONVERSATIONS}) AND author_id = ?
            LIMIT ?)`,
        input.actingUserId,
        input.actingUserId,
        input.actingUserId,
        input.authorId,
        below,
      )
      .one();
    if (Number(n) < below) return "author";
  }
  if (input.hasAttachment) {
    const { n } = sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM attachments WHERE status = 'attached' LIMIT ?)",
        below,
      )
      .one();
    if (Number(n) < below) return "attachment";
  }
  return null;
}

/**
 * Adds to a page read from the search index the Messages that have no search
 * key, which no index walk reaches, so a Search with only filters returns
 * them on every route. `rows` must already be the page's first rows in
 * `(created_at DESC, id DESC)` order.
 */
function withUnindexed(
  sql: DomainSqlStorage,
  input: SearchPageInput,
  scope: PageScope,
  limit: number,
  rows: SearchPageRow[],
): SearchPageRow[] {
  // The table is empty unless a key assignment failed, so check before paging.
  if (sql.exec("SELECT 1 AS found FROM search_unindexed_messages LIMIT 1").toArray().length === 0) {
    return rows;
  }
  const unindexed = readFromMessages(sql, input, scope, limit, "unindexed");
  return [...rows, ...unindexed].sort(newestFirst).slice(0, limit);
}

interface SearchPageInput {
  readonly actingUserId: string;
  readonly ftsQuery: string | null;
  readonly channelSlug: string | null;
  readonly authorId: string | null;
  readonly hasAttachment: boolean;
  readonly before: SearchCursor | null;
  readonly limit: number;
}

/**
 * Reads one Search page, newest first by `(created_at DESC, id DESC)`, plus
 * one more row when more remain. Index entries come back in search key order,
 * newest first, so SQLite stops once the page is full; `SearchRouting` says
 * when the FTS5 query names the caller's Conversations.
 */
function readSearchPage(
  sql: DomainSqlStorage,
  input: SearchPageInput,
  routing: SearchRouting,
): SearchPageRow[] {
  const limit = input.limit + 1;
  const scope = pageScope(input);
  const readable = countReadableConversations(
    sql,
    input.actingUserId,
    input.channelSlug,
    routing.neverNameAbove,
  );
  if (readable === 0) {
    return [];
  }
  const nameable = readable <= routing.neverNameAbove;
  const named = () => namedConversationsMatch(sql, input.actingUserId, input.channelSlug);

  if (input.ftsQuery === null) {
    const sparse = sparseFilter(sql, input, routing.sparseFilterBelow);
    if (sparse !== null || !nameable) {
      return readFromMessages(sql, input, scope, limit, sparse);
    }
    const match = named();
    if (input.authorId === null && !input.hasAttachment) {
      // Every readable index entry passes, so the walk stops at the page.
      const rows = readInKeyOrder(sql, match, scope, scope.fromKey, limit);
      return withUnindexed(sql, input, scope, limit, inCreatedOrder(sql, rows, limit, match, scope));
    }
    // Walks of doubling length, so a dense filter reads at most about twice
    // the entries its page needs.
    const rows: SearchPageRow[] = [];
    let fromKey = scope.fromKey;
    const total = routing.filterProbeEntries;
    for (let read = 0, step = Math.ceil(total / 16); read < total; read += step, step *= 2) {
      const entries = Math.min(step, total - read);
      const probe = probeInKeyOrder(sql, match, { ...scope, fromKey }, entries, limit - rows.length);
      rows.push(...probe.rows);
      if (rows.length === limit || probe.lastKey === null) {
        return withUnindexed(sql, input, scope, limit, inCreatedOrder(sql, rows, limit, match, scope));
      }
      fromKey = probe.lastKey + 1;
    }
    return readFromMessages(sql, input, scope, limit, null);
  }

  const text = `{body attachment_names} : (${input.ftsQuery})`;
  if (nameable && readable <= routing.alwaysNameUpTo) {
    const match = `${named()} AND ${text}`;
    return inCreatedOrder(sql, readInKeyOrder(sql, match, scope, scope.fromKey, limit), limit, match, scope);
  }
  if (!nameable) {
    return inCreatedOrder(sql, readInKeyOrder(sql, text, scope, scope.fromKey, limit), limit, text, scope);
  }
  const probe = probeInKeyOrder(sql, text, scope, routing.probeMatchesPerConversation * readable, limit);
  if (probe.rows.length === limit || probe.lastKey === null) {
    return inCreatedOrder(sql, probe.rows, limit, text, scope);
  }
  const match = `${named()} AND ${text}`;
  const rest = readInKeyOrder(sql, match, scope, probe.lastKey + 1, limit - probe.rows.length);
  return inCreatedOrder(sql, [...probe.rows, ...rest], limit, match, scope);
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
    const channel = joinedChannelSummary(row.conversation_id, row);
    return channel === null ? null : { id: row.conversation_id, kind: "channel", channel, dm: null };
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
  routing: SearchRouting = SEARCH_ROUTING,
): SearchMessagesResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  if (isSearchIndexRebuilding(sql)) {
    return { status: "rebuilding" };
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
    channelSlug:
      filters.channelSlug === null
        ? null
        : currentSlugFor(sql, input.actingUserId, filters.channelSlug),
    authorId,
    hasAttachment: filters.hasAttachment,
    before: input.before,
    limit: input.limit,
  }, routing);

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
    const highlights = buildSearchMatchHighlights(message.attachments, terms);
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
