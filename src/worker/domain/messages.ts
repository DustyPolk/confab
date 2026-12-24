/**
 * Message reads, Thread metadata, ordering, and idempotent root sends against
 * the Workspace DO database. Callers run these functions inside one DO
 * `transactionSync`, so per-Conversation sequence assignment, idempotency
 * lookups, and inserts are atomic and concurrent sends serialize.
 *
 * Message rules enforced here:
 * - access is re-checked via the shared Conversation access helper;
 * - each new Message (root or Reply) receives the next per-Conversation
 *   sequence; Replies consume that shared sequence and are written by the
 *   Thread domain module;
 * - `(author_id, client_message_id)` is unique: a matching retry returns the
 *   original Message without consuming a sequence, while reusing a key for a
 *   different Conversation, body, or thread root is a conflict;
 * - root Message DTOs carry derived Thread metadata (`replyCount`,
 *   `lastReplyAt`, `lastReplyAuthor`, `version`) plus viewer-specific
 *   `threadParticipant`/`unreadReplyCount`; Replies carry `thread: null` and
 *   viewer-neutral `false`/`0` Thread fields;
 * - creating a root Message registers its author as a Thread participant at
 *   the root sequence;
 * - each Message DTO carries its structured direct Mentions (resolved inside
 *   the send transaction to active Members with Conversation access), ordered
 *   by Handle ascending; Tombstones expose `mentions: []`;
 * - only a Message's author may edit it, and an edit overwrites the body in
 *   place (setting `editedAt`, reconciling Mention records, keeping no history,
 *   and preserving identity, sequence, and Thread relation); edits are rejected
 *   for Tombstones;
 * - authors may delete their own Messages where they still have Conversation
 *   access, and Admins may delete any Message in a public Channel (with no
 *   private-Channel or DM override); deletion produces a content-free
 *   Tombstone in place that keeps identity, sequence, and Thread Replies and
 *   rejects further edits, deletes, and Replies.
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  Attachment,
  LinkPreview,
  Poll,
  Message,
  MessageAuthor,
  ChannelMention,
  MessageMention,
  ReactionSummary,
  ThreadReadState,
  ThreadSummary,
} from "../../shared/api";
import {
  buildAroundWindow,
  formatSequenceCursor,
  isCompatibleMessageReplay,
  type MessageWindowCursor,
} from "../../shared/messages";
import type { NewPoll } from "../../shared/polls";
import { buildReactionsByMessage } from "../../shared/reactions";
import { isBot } from "../../shared/bots";
import { isWebhookAuthor } from "../../shared/webhooks";
import type { RateLimitConfig } from "../config";
import type { AttachmentClaimError } from "./attachments";
import {
  checkPendingAttachmentsForClaim,
  claimPendingAttachments,
  listAttachmentsByMessage,
  messageHasAttachments,
} from "./attachments";
import { isActiveAdmin, isActiveMember } from "./auth";
import { readLinkPreviewsByMessage } from "./link-previews";
import { insertPoll, readPollsByMessage } from "./polls";
import {
  checkConversationAccess,
  checkConversationChangeAccess,
  checkConversationPostAccess,
  readConversationAudience,
} from "./conversation-access";
import {
  insertMentionsForBody,
  readMentionsByMessage,
  registerMentionThreadParticipants,
} from "./mentions";
import {
  reconcileMessageRelations,
  removeMessageRelations,
  type MessageRelationContext,
} from "./message-relations";
import {
  readThreadReadStates,
  readThreadViewerStates,
  registerThreadParticipant,
  type ThreadViewerState,
} from "./read-state";
import {
  consumeRateLimit,
  messageEditRateLimitBucket,
  messageSendRateLimitBucket,
} from "./rate-limit";
import { indexMessageForSearch } from "./search-index";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

/** Viewer-specific Thread fields for Replies: always non-participant with no unread Replies. */
const NO_THREAD_VIEWER_STATE: ThreadViewerState = {
  threadParticipant: false,
  unreadReplyCount: 0,
};

export type MessageRow = {
  id: string;
  conversation_id: string;
  author_id: string;
  sequence: number;
  body: string;
  client_message_id: string;
  root_message_id: string | null;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  reactions_version: number;
  link_preview_version: number;
  channel_mention: ChannelMention | null;
  author_handle: string;
  author_display_name: string;
  author_avatar_id: string | null;
};

/** Every column of a `MessageRow`, from `messages m` joined with its author `users u`. */
export const MESSAGE_COLUMNS = `
    m.id,
    m.conversation_id,
    m.author_id,
    m.sequence,
    m.body,
    m.client_message_id,
    m.root_message_id,
    m.created_at,
    m.edited_at,
    m.deleted_at,
    m.reactions_version,
    m.link_preview_version,
    m.channel_mention,
    u.handle AS author_handle,
    u.display_name AS author_display_name,
    u.avatar_id AS author_avatar_id`;

export const MESSAGE_SELECT = `SELECT ${MESSAGE_COLUMNS}
  FROM messages m
  JOIN users u ON u.id = m.author_id`;

type AuthorColumns = {
  author_id: string;
  author_handle: string;
  author_display_name: string;
  author_avatar_id: string | null;
};

/** Builds the email-free author reference attached to a Message or Thread summary. */
function toMessageAuthor(row: AuthorColumns): MessageAuthor {
  return {
    id: row.author_id,
    handle: row.author_handle,
    displayName: row.author_display_name,
    avatar: deriveAvatar(row.author_handle, row.author_display_name, row.author_avatar_id),
  };
}

type ThreadVersionRow = {
  id: string;
  thread_version: number;
};

type ReplyAggregateRow = {
  root_message_id: string;
  reply_count: number;
  max_sequence: number;
};

type LatestReplyRow = {
  root_message_id: string;
  created_at: string;
  author_id: string;
  author_handle: string;
  author_display_name: string;
  author_avatar_id: string | null;
};

/**
 * Reads derived Thread summaries for a page of root Messages inside
 * `conversationId` using a small constant number of batched queries.
 * `replyCount` counts non-Tombstone Replies; `lastReplyAt`/`lastReplyAuthor`
 * identify the non-Tombstone Reply with the highest Conversation sequence.
 * `version` is the root's monotonic `thread_version`.
 */
export function readThreadSummaries(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageIds: readonly string[],
): Map<string, ThreadSummary> {
  const summaries = new Map<string, ThreadSummary>();
  const uniqueIds = [...new Set(rootMessageIds)];
  if (uniqueIds.length === 0) {
    return summaries;
  }

  const versions = new Map<string, number>();
  for (const row of queryInBatches<ThreadVersionRow, string>(
    sql,
    uniqueIds,
    (placeholders, batch) => ({
      // The unary plus keeps SQLite on the primary key. Without it, a long ID
      // list makes the planner walk every Message in the Conversation.
      query: `SELECT id, thread_version
                FROM messages
               WHERE id IN (${placeholders}) AND +conversation_id = ?`,
      params: [...batch, conversationId],
    }),
  )) {
    versions.set(row.id, Number(row.thread_version));
  }

  const replyCounts = new Map<string, number>();
  const latestSequences: number[] = [];
  for (const row of queryInBatches<ReplyAggregateRow, string>(
    sql,
    uniqueIds,
    (placeholders, batch) => ({
      query: `SELECT root_message_id, COUNT(*) AS reply_count, MAX(sequence) AS max_sequence
                FROM messages
               WHERE conversation_id = ?
                 AND root_message_id IN (${placeholders})
                 AND deleted_at IS NULL
               GROUP BY root_message_id`,
      params: [conversationId, ...batch],
    }),
  )) {
    const count = Number(row.reply_count);
    if (count > 0) {
      replyCounts.set(row.root_message_id, count);
      latestSequences.push(Number(row.max_sequence));
    }
  }

  const latestByRoot = new Map<string, LatestReplyRow>();
  if (latestSequences.length > 0) {
    for (const row of queryInBatches<LatestReplyRow, number>(
      sql,
      latestSequences,
      (placeholders, batch) => ({
        query: `SELECT
                  m.root_message_id,
                  m.created_at,
                  m.author_id,
                  u.handle AS author_handle,
                  u.display_name AS author_display_name,
                  u.avatar_id AS author_avatar_id
                FROM messages m
                JOIN users u ON u.id = m.author_id
               WHERE m.conversation_id = ?
                 AND m.sequence IN (${placeholders})`,
        params: [conversationId, ...batch],
      }),
    )) {
      latestByRoot.set(row.root_message_id, row);
    }
  }

  for (const rootMessageId of uniqueIds) {
    const version = versions.get(rootMessageId) ?? 0;
    const replyCount = replyCounts.get(rootMessageId) ?? 0;
    if (replyCount === 0) {
      summaries.set(rootMessageId, {
        replyCount: 0,
        lastReplyAt: null,
        lastReplyAuthor: null,
        version,
      });
      continue;
    }
    const latest = latestByRoot.get(rootMessageId);
    if (latest === undefined) {
      throw new Error("Thread reply count without a newest Reply.");
    }
    summaries.set(rootMessageId, {
      replyCount,
      lastReplyAt: latest.created_at,
      lastReplyAuthor: toMessageAuthor(latest),
      version,
    });
  }
  return summaries;
}

/** Reads the derived Thread summary for one root Message inside `conversationId`. */
export function readThreadSummary(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
): ThreadSummary {
  return (
    readThreadSummaries(sql, conversationId, [rootMessageId]).get(rootMessageId) ?? {
      replyCount: 0,
      lastReplyAt: null,
      lastReplyAuthor: null,
      version: 0,
    }
  );
}

type ReactionJoinRow = {
  message_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

/**
 * Reads Reaction rows for a set of Messages in batched queries and aggregates
 * them into deterministic viewer-aware summaries. Rows for Tombstones are
 * absent (deletion clears them); callers still pass `[]` for Tombstones.
 */
function readReactionsByMessage(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
  viewerUserId: string,
): Map<string, ReactionSummary[]> {
  const rows = queryInBatches<ReactionJoinRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `SELECT r.message_id, r.user_id, r.emoji, r.created_at, u.handle, u.display_name, u.avatar_id
              FROM message_reactions r
              JOIN users u ON u.id = r.user_id
             WHERE r.message_id IN (${placeholders})`,
    params: batch,
  }));
  return buildReactionsByMessage(
    rows.map((row) => ({
      messageId: row.message_id,
      userId: row.user_id,
      emoji: row.emoji,
      createdAt: row.created_at,
      handle: row.handle,
      displayName: row.display_name,
      avatarId: row.avatar_id,
    })),
    viewerUserId,
  );
}

const EMPTY_THREAD_SUMMARY: ThreadSummary = {
  replyCount: 0,
  lastReplyAt: null,
  lastReplyAuthor: null,
  version: 0,
};

/**
 * Maps a selected Message row and its already-batched Attachments, Reactions,
 * structured Mentions, Thread summary, and viewer-specific Thread fields to
 * its canonical DTO. Tombstones always expose `attachments: []`,
 * `reactions: []`, and `mentions: []`, and keep their last `reactionsVersion`.
 */
function buildMessageDto(
  row: MessageRow,
  attachments: Attachment[],
  reactions: ReactionSummary[],
  mentions: MessageMention[],
  linkPreview: LinkPreview | null,
  poll: Poll | undefined,
  threadSummary: ThreadSummary | null,
  viewerThreadState: ThreadViewerState,
): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sequence: Number(row.sequence),
    author: toMessageAuthor(row),
    body: row.body,
    attachments: row.deleted_at === null ? attachments : [],
    mentions: row.deleted_at === null ? mentions : [],
    channelMention: row.channel_mention,
    clientMessageId: row.client_message_id,
    rootMessageId: row.root_message_id,
    thread: row.root_message_id === null ? (threadSummary ?? EMPTY_THREAD_SUMMARY) : null,
    reactions: row.deleted_at === null ? reactions : [],
    reactionsVersion: Number(row.reactions_version),
    linkPreview,
    linkPreviewVersion: Number(row.link_preview_version),
    ...(poll === undefined ? {} : { poll }),
    threadParticipant:
      row.root_message_id === null ? viewerThreadState.threadParticipant : false,
    unreadReplyCount:
      row.root_message_id === null ? viewerThreadState.unreadReplyCount : 0,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
  };
}

/**
 * Maps one selected Message row to its canonical DTO for `viewerUserId`,
 * delegating to the same batched hydration path used for pages.
 */
export function toMessage(
  sql: DomainSqlStorage,
  row: MessageRow,
  viewerUserId: string,
): Message {
  return toMessages(sql, [row], viewerUserId)[0]!;
}

/**
 * Maps a page of selected Message rows to canonical DTOs for `viewerUserId`,
 * loading Attachments, Reactions, Mentions, Thread summaries, and viewer
 * Thread states in batched queries instead of per-row N+1 queries.
 */
export function toMessages(
  sql: DomainSqlStorage,
  rows: readonly MessageRow[],
  viewerUserId: string,
): Message[] {
  if (rows.length === 0) {
    return [];
  }
  const liveIds = rows
    .filter((row) => row.deleted_at === null)
    .map((row) => row.id);
  const attachmentsByMessage = listAttachmentsByMessage(sql, liveIds);
  const reactionsByMessage = readReactionsByMessage(sql, liveIds, viewerUserId);
  const mentionsByMessage = readMentionsByMessage(sql, liveIds);
  const previewsByMessage = readLinkPreviewsByMessage(sql, liveIds);
  const pollsByMessage = readPollsByMessage(sql, liveIds);
  const threadSummaries = new Map<string, ThreadSummary>();
  const viewerStates = new Map<string, ThreadViewerState>();
  const rootsByConversation = new Map<string, string[]>();
  for (const row of rows) {
    if (row.root_message_id !== null) {
      continue;
    }
    const rootIds = rootsByConversation.get(row.conversation_id);
    if (rootIds === undefined) {
      rootsByConversation.set(row.conversation_id, [row.id]);
    } else {
      rootIds.push(row.id);
    }
  }
  for (const [conversationId, rootIds] of rootsByConversation) {
    for (const [rootMessageId, summary] of readThreadSummaries(sql, conversationId, rootIds)) {
      threadSummaries.set(rootMessageId, summary);
    }
    for (const [rootMessageId, state] of readThreadViewerStates(
      sql,
      conversationId,
      rootIds,
      viewerUserId,
    )) {
      viewerStates.set(rootMessageId, state);
    }
  }
  return rows.map((row) =>
    buildMessageDto(
      row,
      row.deleted_at === null ? (attachmentsByMessage.get(row.id) ?? []) : [],
      row.deleted_at === null ? (reactionsByMessage.get(row.id) ?? []) : [],
      row.deleted_at === null ? (mentionsByMessage.get(row.id) ?? []) : [],
      previewsByMessage.get(row.id) ?? null,
      pollsByMessage.get(row.id),
      row.root_message_id === null ? (threadSummaries.get(row.id) ?? EMPTY_THREAD_SUMMARY) : null,
      viewerStates.get(row.id) ?? NO_THREAD_VIEWER_STATE,
    ),
  );
}

/**
 * Reads one canonical Message by its opaque ID for `viewerUserId`, or null
 * when it does not exist. Reaction summaries are viewer-specific.
 */
export function findMessageById(
  sql: DomainSqlStorage,
  messageId: string,
  viewerUserId: string,
): Message | null {
  return readMessageViews(sql, messageId, [viewerUserId])?.forViewer(viewerUserId) ?? null;
}

/** One Message as seen by each of several viewers. */
export interface MessageViews {
  /**
   * The canonical Message for `viewerUserId`, equal to
   * `findMessageById(sql, messageId, viewerUserId)` at the snapshot it was read
   * in. Viewers whose viewer-specific fields match share one object, so callers
   * can serialize once per distinct view.
   */
  forViewer(viewerUserId: string): Message;
}

/**
 * Reads one Message for many viewers at once (realtime fanout): the
 * viewer-neutral DTO is hydrated once, and only the viewer-specific fields
 * (`reactions[].reactedByMe`, and `threadParticipant` / `unreadReplyCount` on
 * roots) are resolved per viewer, with Thread participation for every listed
 * viewer read in batched queries. Returns null when the Message does not exist.
 * `forViewer` throws for a viewer outside `viewerUserIds`.
 * Any new viewer-specific Message field must be resolved here too.
 */
export function readMessageViews(
  sql: DomainSqlStorage,
  messageId: string,
  viewerUserIds: readonly string[],
): MessageViews | null {
  const row = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId)
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  const neutral = toMessage(sql, row, "");
  const isRoot = neutral.rootMessageId === null;
  const threadStates = isRoot
    ? readThreadReadStates(sql, neutral.conversationId, neutral.id, viewerUserIds)
    : new Map<string, ThreadReadState>();
  const views = new Map<string, Message>();

  return {
    forViewer(viewerUserId) {
      let threadState = NO_THREAD_VIEWER_STATE;
      if (isRoot) {
        const state = threadStates.get(viewerUserId);
        if (state === undefined) {
          throw new Error(`readMessageViews: viewer ${viewerUserId} was not in the batched viewer list`);
        }
        if (state.participant) {
          threadState = { threadParticipant: true, unreadReplyCount: state.unreadReplyCount };
        }
      }
      const reactedByMe = neutral.reactions.map((summary) =>
        summary.reactors.some((reactor) => reactor.id === viewerUserId),
      );
      const key = `${threadState.threadParticipant ? 1 : 0}:${threadState.unreadReplyCount}:${reactedByMe
        .map((reacted) => (reacted ? 1 : 0))
        .join("")}`;
      let view = views.get(key);
      if (view === undefined) {
        view = {
          ...neutral,
          reactions: neutral.reactions.map((summary, index) =>
            reactedByMe[index] ? { ...summary, reactedByMe: true } : summary,
          ),
          threadParticipant: threadState.threadParticipant,
          unreadReplyCount: threadState.unreadReplyCount,
        };
        views.set(key, view);
      }
      return view;
    },
  };
}

/**
 * Assigns and persists the next per-Conversation sequence inside the caller's
 * transaction. Returns null when the Conversation row does not exist.
 */
export function assignNextSequence(sql: DomainSqlStorage, conversationId: string): number | null {
  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return null;
  }
  const sequence = Number(conversation.last_sequence) + 1;
  sql.exec(
    "UPDATE conversations SET last_sequence = ? WHERE id = ?",
    sequence,
    conversationId,
  );
  return sequence;
}

export interface ListMessagesInput {
  actingUserId: string;
  conversationId: string;
  /** Mutually exclusive pagination cursor (`latest`, `before`, `after`, or `around`). */
  cursor?: MessageWindowCursor;
  /**
   * Backward-compatible shorthand for `{ kind: "before", sequence }`. Ignored
   * when `cursor` is explicitly provided.
   */
  beforeSequence?: number | null;
  /** Validated page size (default 50, capped at 100 by the route). */
  limit: number;
}

export type ListMessagesResult =
  | {
      status: "ok";
      messages: Message[];
      nextCursor: string | null;
      hasOlder: boolean;
      hasNewer: boolean;
      nextBeforeCursor: string | null;
      nextAfterCursor: string | null;
      /** Conversation sequence counter at snapshot time (includes Replies). */
      latestSequence: number;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

function hasRootMessageBeyond(
  sql: DomainSqlStorage,
  conversationId: string,
  direction: "older" | "newer",
  sequence: number,
): boolean {
  const operator = direction === "older" ? "<" : ">";
  const rows = sql
    .exec<{ found: number }>(
      `SELECT 1 AS found
         FROM messages
        WHERE conversation_id = ?
          AND root_message_id IS NULL
          AND sequence ${operator} ?
        LIMIT 1`,
      conversationId,
      sequence,
    )
    .toArray();
  return rows.length > 0;
}

/**
 * Lists main-timeline root Messages for a Conversation member, newest-first by
 * sequence. Supports `latest` (newest page), `before=<seq>` (older page),
 * `after=<seq>` (newer page), and `around=<seq>` (balanced window centered on
 * `<seq>`). Lookahead rows determine `hasOlder`/`hasNewer` and cursors so
 * bidirectional paging never produces gaps or duplicates even when Replies
 * occupy intervening Conversation sequences.
 */
export function listMessages(sql: DomainSqlStorage, input: ListMessagesInput): ListMessagesResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      input.conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return { status: "not_found" };
  }
  const latestSequence = Number(conversation.last_sequence);

  const cursor: MessageWindowCursor =
    input.cursor ??
    (input.beforeSequence !== undefined && input.beforeSequence !== null
      ? { kind: "before", sequence: input.beforeSequence }
      : { kind: "latest" });

  let pageRows: MessageRow[];
  let hasOlder = false;
  let hasNewer = false;
  let nextBeforeCursor: string | null = null;
  let nextAfterCursor: string | null = null;

  switch (cursor.kind) {
    case "latest": {
      const rows = sql
        .exec<MessageRow>(
          `${MESSAGE_SELECT}
            WHERE m.conversation_id = ? AND m.root_message_id IS NULL
            ORDER BY m.sequence DESC
            LIMIT ?`,
          input.conversationId,
          input.limit + 1,
        )
        .toArray();
      hasOlder = rows.length > input.limit;
      pageRows = rows.slice(0, input.limit);
      const oldest = pageRows[pageRows.length - 1];
      nextBeforeCursor =
        hasOlder && oldest !== undefined ? formatSequenceCursor(Number(oldest.sequence)) : null;
      hasNewer = false;
      nextAfterCursor = null;
      break;
    }
    case "before": {
      const rows = sql
        .exec<MessageRow>(
          `${MESSAGE_SELECT}
            WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence < ?
            ORDER BY m.sequence DESC
            LIMIT ?`,
          input.conversationId,
          cursor.sequence,
          input.limit + 1,
        )
        .toArray();
      hasOlder = rows.length > input.limit;
      pageRows = rows.slice(0, input.limit);
      const oldest = pageRows[pageRows.length - 1];
      const newest = pageRows[0];
      nextBeforeCursor =
        hasOlder && oldest !== undefined ? formatSequenceCursor(Number(oldest.sequence)) : null;
      if (newest !== undefined) {
        const newestSeq = Number(newest.sequence);
        hasNewer = hasRootMessageBeyond(sql, input.conversationId, "newer", newestSeq);
        nextAfterCursor = hasNewer ? formatSequenceCursor(newestSeq) : null;
      }
      break;
    }
    case "after": {
      const rowsAsc = sql
        .exec<MessageRow>(
          `${MESSAGE_SELECT}
            WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence > ?
            ORDER BY m.sequence ASC
            LIMIT ?`,
          input.conversationId,
          cursor.sequence,
          input.limit + 1,
        )
        .toArray();
      hasNewer = rowsAsc.length > input.limit;
      pageRows = rowsAsc.slice(0, input.limit).reverse();
      const oldest = pageRows[pageRows.length - 1];
      const newest = pageRows[0];
      nextAfterCursor =
        hasNewer && newest !== undefined ? formatSequenceCursor(Number(newest.sequence)) : null;
      if (oldest !== undefined) {
        const oldestSeq = Number(oldest.sequence);
        hasOlder = hasRootMessageBeyond(sql, input.conversationId, "older", oldestSeq);
        nextBeforeCursor = hasOlder ? formatSequenceCursor(oldestSeq) : null;
      }
      break;
    }
    case "around": {
      const olderAndAnchorDesc = sql
        .exec<MessageRow>(
          `${MESSAGE_SELECT}
            WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence <= ?
            ORDER BY m.sequence DESC
            LIMIT ?`,
          input.conversationId,
          cursor.sequence,
          input.limit + 1,
        )
        .toArray();
      const newerAsc = sql
        .exec<MessageRow>(
          `${MESSAGE_SELECT}
            WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence > ?
            ORDER BY m.sequence ASC
            LIMIT ?`,
          input.conversationId,
          cursor.sequence,
          input.limit + 1,
        )
        .toArray();
      const windowed = buildAroundWindow(
        olderAndAnchorDesc.map((row) => ({ sequence: Number(row.sequence), row })),
        newerAsc.map((row) => ({ sequence: Number(row.sequence), row })),
        cursor.sequence,
        input.limit,
      );
      pageRows = windowed.items.map((item) => item.row);
      hasOlder = windowed.hasOlder;
      hasNewer = windowed.hasNewer;
      nextBeforeCursor = windowed.nextBeforeCursor;
      nextAfterCursor = windowed.nextAfterCursor;
      break;
    }
    default: {
      const _exhaustive: never = cursor;
      return _exhaustive;
    }
  }

  return {
    status: "ok",
    messages: toMessages(sql, pageRows, input.actingUserId),
    nextCursor: nextBeforeCursor,
    hasOlder,
    hasNewer,
    nextBeforeCursor,
    nextAfterCursor,
    latestSequence,
  };
}

export interface SendMessageInput {
  actingUserId: string;
  conversationId: string;
  /** Opaque Message ID generated by the Worker for a new Message. */
  messageId: string;
  body: string;
  /** Ordered pending Attachment IDs to claim atomically with this Message. */
  attachmentIds: string[];
  clientMessageId: string;
  poll?: NewPoll;
}

/** Who has Confab open right now, read only when a Message mentions `@here`. */
export type ReadOnlineUserIds = () => ReadonlySet<string>;

export type SendMessageResult =
  | { status: "created"; message: Message }
  | { status: "replayed"; message: Message }
  | { status: "invalid_attachments"; reason: AttachmentClaimError }
  | { status: "conflict" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "dm_participant_not_active" }
  | { status: "archived" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Returns the stored Message for an author's client idempotency key, across
 * all Conversations, or null when the key is unused. The DM and Reply send
 * paths check this before writing so reusing a key for another target is a
 * conflict rather than a duplicate. Root Messages carry their current derived
 * Thread metadata; Replies carry `thread: null`.
 */
export function findMessageByClientKey(
  sql: DomainSqlStorage,
  authorId: string,
  clientMessageId: string,
): Message | null {
  const row = sql
    .exec<MessageRow>(
      `${MESSAGE_SELECT}
        WHERE m.author_id = ? AND m.client_message_id = ?
        LIMIT 1`,
      authorId,
      clientMessageId,
    )
    .toArray()[0];
  // The caller is always the author replaying their own key, so the Reaction
  // summary is built from that author's perspective.
  return row === undefined ? null : toMessage(sql, row, authorId);
}

export interface InsertMessageInConversationInput {
  actingUserId: string;
  conversationId: string;
  /** Target Thread root ID for a Reply, or null for a root Message. */
  rootMessageId: string | null;
  /**
   * Optional hook invoked only when creating a brand-new Message (after
   * idempotency and pending-Attachment checks pass) to lazily insert a new
   * Conversation row (used by first-DM sends so rejected sends never leave an
   * empty DM behind).
   */
  ensureConversation?: (createdAt: string) => void;
  /**
   * Whether the targeted Thread root is already Tombstoned. Evaluated after
   * idempotent replay so retries of existing Replies still replay while new
   * Replies are rejected with `message_deleted`.
   */
  rootDeleted?: boolean;
  /** Opaque Message ID generated by the Worker for a new Message. */
  messageId: string;
  body: string;
  /** Ordered pending Attachment IDs to claim atomically with this Message. */
  attachmentIds: string[];
  clientMessageId: string;
  poll?: NewPoll;
  /** Given only for a root Message to an existing Conversation, which may mention a whole Channel. */
  onlineUserIds?: ReadOnlineUserIds;
  /** The author is a webhook, which mentions nobody and takes part in no Thread. */
  fromWebhook?: boolean;
  /** How far the author had read, when they wrote it earlier than now. */
  seenSequence?: number;
}

export type InsertMessageInConversationResult =
  | { status: "created"; message: Message }
  | { status: "replayed"; message: Message }
  | { status: "invalid_attachments"; reason: AttachmentClaimError }
  | { status: "conflict" }
  | { status: "not_found" }
  | { status: "message_deleted" };

/**
 * Shared atomic Message insertion engine for root Messages, Replies, and
 * first/subsequent DMs. Callers have already verified Conversation access and
 * target validity; this function performs the single idempotency lookup,
 * pending-Attachment validation, optional lazy Conversation creation, sequence
 * assignment, Message insert, Attachment claim, Mention resolution, Thread
 * version bump (for Replies), and Thread participant registration inside the
 * caller's Workspace DO transaction.
 */
export function insertMessageInConversation(
  sql: DomainSqlStorage,
  input: InsertMessageInConversationInput,
  nowMs: number = Date.now(),
): InsertMessageInConversationResult {
  const existing = findMessageByClientKey(sql, input.actingUserId, input.clientMessageId);
  if (existing !== null) {
    if (
      isCompatibleMessageReplay(
        {
          conversationId: existing.conversationId,
          body: existing.body,
          rootMessageId: existing.rootMessageId,
          attachmentIds: existing.attachments.map((attachment) => attachment.id),
          poll:
            existing.poll === undefined
              ? null
              : {
                  options: existing.poll.options.map(({ text }) => text),
                  multiple: existing.poll.multiple,
                },
        },
        {
          conversationId: input.conversationId,
          body: input.body,
          rootMessageId: input.rootMessageId,
          attachmentIds: input.attachmentIds,
          poll: input.poll,
        },
      )
    ) {
      return { status: "replayed", message: existing };
    }
    return { status: "conflict" };
  }

  if (input.rootDeleted) {
    return { status: "message_deleted" };
  }

  const claim = checkPendingAttachmentsForClaim(sql, {
    uploaderId: input.actingUserId,
    attachmentIds: input.attachmentIds,
    nowMs,
  });
  if (!claim.ok) {
    return { status: "invalid_attachments", reason: claim.reason };
  }

  const createdAt = new Date(nowMs).toISOString();
  input.ensureConversation?.(createdAt);

  const sequence = assignNextSequence(sql, input.conversationId);
  if (sequence === null) {
    return { status: "not_found" };
  }
  sql.exec(
    `INSERT INTO messages (
       id, conversation_id, author_id, sequence, body, client_message_id,
       root_message_id, created_at, edited_at, deleted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    input.messageId,
    input.conversationId,
    input.actingUserId,
    sequence,
    input.body,
    input.clientMessageId,
    input.rootMessageId,
    createdAt,
  );
  claimPendingAttachments(sql, {
    uploaderId: input.actingUserId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    attachmentIds: input.attachmentIds,
    nowMs,
  });
  if (input.poll !== undefined) {
    insertPoll(sql, input.messageId, input.poll);
  }
  indexMessageForSearch(sql, {
    messageId: input.messageId,
    conversationId: input.conversationId,
    body: input.body,
    hasAttachments: input.attachmentIds.length > 0,
  });
  const resolvedMentions = input.fromWebhook
    ? []
    : insertMentionsForBody(sql, {
        messageId: input.messageId,
        conversationId: input.conversationId,
        body: input.body,
        at: createdAt,
        authorId: input.actingUserId,
        onlineUserIds: input.onlineUserIds ?? null,
      });
  if (input.rootMessageId !== null) {
    sql.exec(
      "UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?",
      input.rootMessageId,
    );
  }
  const threadRootId = input.rootMessageId ?? input.messageId;
  // A root or Reply author becomes a Thread participant at their own sequence, or
  // as far as they had read if they wrote it earlier;
  // existing participants keep their current read position and never move back.
  if (!input.fromWebhook) {
    registerThreadParticipant(sql, {
      rootMessageId: threadRootId,
      conversationId: input.conversationId,
      userId: input.actingUserId,
      source: input.rootMessageId === null ? "root_author" : "reply_author",
      readSequence: input.seenSequence ?? sequence,
      nowMs,
    });
  }
  // Mentioned Members become Thread participants immediately before the
  // mentioning Message (sequence - 1); the author registered above keeps their
  // sequence even on self-mentions.
  registerMentionThreadParticipants(sql, {
    rootMessageId: threadRootId,
    conversationId: input.conversationId,
    mentioningSequence: sequence,
    userIds: resolvedMentions.map((mention) => mention.userId),
    nowMs,
  });

  const insertedRow = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, input.messageId)
    .toArray()[0];
  if (insertedRow === undefined) {
    throw new Error("Message insert did not produce a readable row.");
  }
  return { status: "created", message: toMessage(sql, insertedRow, input.actingUserId) };
}

/**
 * Sends one root Message as the acting Member. In one transaction: re-check
 * active Membership, consume the per-Member `messageSend` rate limit, re-check
 * Conversation post access, then delegate to `insertMessageInConversation` for
 * idempotency, pending-Attachment claiming, sequence assignment, Mention
 * resolution, and Thread participant registration.
 */
export function sendMessage(
  sql: DomainSqlStorage,
  input: SendMessageInput,
  /** Null for a Message whose sending was counted earlier. */
  rateLimit: RateLimitConfig | null,
  nowMs: number = Date.now(),
  onlineUserIds: ReadOnlineUserIds = () => new Set(),
): SendMessageResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  if (rateLimit !== null) {
    const rate = consumeRateLimit(
      sql,
      {
        bucket: messageSendRateLimitBucket(input.actingUserId),
        maxAttempts: rateLimit.maxAttempts,
        windowSeconds: rateLimit.windowSeconds,
      },
      nowMs,
    );
    if (!rate.allowed) {
      return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
    }
  }

  const access = checkConversationPostAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const inserted = insertMessageInConversation(
    sql,
    {
      actingUserId: input.actingUserId,
      conversationId: input.conversationId,
      rootMessageId: null,
      messageId: input.messageId,
      body: input.body,
      attachmentIds: input.attachmentIds,
      clientMessageId: input.clientMessageId,
      poll: input.poll,
      onlineUserIds,
    },
    nowMs,
  );
  if (inserted.status === "message_deleted") {
    throw new Error("Root Message insertion unexpectedly returned message_deleted.");
  }
  return inserted;
}

/**
 * Timestamp of the newest root Message in a Conversation, used for sidebar
 * `lastActivityAt`; null while the Conversation has no root Messages. Replies
 * do not change `lastActivityAt`, so Thread activity never reorders sidebars
 * or counts as Conversation activity; ticket 15/17 add root/thread unread
 * indicators instead.
 */
export function latestRootMessageCreatedAt(sql: DomainSqlStorage, conversationId: string): string | null {
  const row = sql
    .exec<{ created_at: string }>(
      `SELECT created_at
         FROM messages
        WHERE conversation_id = ? AND root_message_id IS NULL
        ORDER BY sequence DESC
        LIMIT 1`,
      conversationId,
    )
    .toArray()[0];
  return row?.created_at ?? null;
}

/**
 * Minimal Message row read for edit/delete/Reaction authorization and
 * Tombstone state. Exported so the Reaction domain reuses the same access
 * ordering (unknown Message, then Conversation access, then Tombstone state).
 */
export type MessageAccessRow = {
  id: string;
  conversation_id: string;
  author_id: string;
  sequence: number;
  root_message_id: string | null;
  deleted_at: string | null;
};

export function findMessageAccessRow(
  sql: DomainSqlStorage,
  messageId: string,
): MessageAccessRow | null {
  const row = sql
    .exec<MessageAccessRow>(
      `SELECT id, conversation_id, author_id, sequence, root_message_id, deleted_at
         FROM messages
        WHERE id = ?`,
      messageId,
    )
    .toArray()[0];
  return row ?? null;
}

function relationContext(row: {
  id: string;
  conversation_id: string;
  sequence: number;
  root_message_id: string | null;
}, at: string): MessageRelationContext {
  return {
    messageId: row.id,
    conversationId: row.conversation_id,
    rootMessageId: row.root_message_id,
    sequence: Number(row.sequence),
    at,
  };
}

function requireMessageById(
  sql: DomainSqlStorage,
  messageId: string,
  viewerUserId: string,
): Message {
  const message = findMessageById(sql, messageId, viewerUserId);
  if (message === null) {
    throw new Error("Message mutation did not produce a readable row.");
  }
  return message;
}

export interface EditMessageInput {
  actingUserId: string;
  messageId: string;
  body: string;
}

export type EditMessageResult =
  | {
      status: "edited";
      message: Message;
      /** Root's current Thread summary for an edited Reply; null for an edited root. */
      rootThread: ThreadSummary | null;
      /**
       * Mentioned Users added and removed by this edit, for targeted live
       * Mention-count and Thread participation updates.
       */
      mentionChanges: {
        addedUserIds: string[];
        removedUserIds: string[];
      };
    }
  | { status: "body_required" }
  | { status: "is_poll" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "message_not_found" }
  | { status: "not_author" }
  | { status: "message_deleted" }
  | { status: "archived" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Edits one Message in place as its author. The acting Member must still be
 * active, consumes the per-Member `messageEdit` rate limit, must still have
 * access to the Conversation, must be the Message's author, and the Message
 * must not be a Tombstone. The body is overwritten and `edited_at` moves to
 * now; no revision history is stored and the Message's id, sequence, author,
 * Conversation, Thread relation, Attachments, and `created_at` are unchanged.
 * Structured Mention records are reconciled from the edited body in the same
 * transaction via `reconcileMessageRelations`.
 * A whitespace-only or empty body is canonicalized to `""` and is accepted only
 * when the Message already has at least one Attachment (`body_required`
 * otherwise, which the route reports as a body validation error). Root Thread
 * metadata does not change, but the result carries it for a Reply edit so
 * realtime events stay self-contained. Callers run this inside one DO
 * transaction and fan out `message.updated` after commit.
 */
export function editMessage(
  sql: DomainSqlStorage,
  input: EditMessageInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): EditMessageResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: messageEditRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const row = findMessageAccessRow(sql, input.messageId);
  if (row === null) {
    return { status: "message_not_found" };
  }
  const access = checkConversationChangeAccess(sql, row.conversation_id, input.actingUserId);
  if (access.status !== "allowed") {
    return { status: access.status };
  }
  if (row.author_id !== input.actingUserId) {
    return { status: "not_author" };
  }
  if (row.deleted_at !== null) {
    return { status: "message_deleted" };
  }

  if (readPollsByMessage(sql, [input.messageId]).size > 0) {
    return { status: "is_poll" };
  }
  const normalizedBody = input.body.trim().length === 0 ? "" : input.body;
  if (normalizedBody === "" && !messageHasAttachments(sql, input.messageId)) {
    return { status: "body_required" };
  }

  const editedAt = new Date(nowMs).toISOString();
  sql.exec(
    "UPDATE messages SET body = ?, edited_at = ? WHERE id = ?",
    normalizedBody,
    editedAt,
    input.messageId,
  );
  const mentionChanges = reconcileMessageRelations(
    sql,
    relationContext(row, editedAt),
    normalizedBody,
  );

  const message = requireMessageById(sql, input.messageId, input.actingUserId);
  return {
    status: "edited",
    message,
    mentionChanges,
    rootThread:
      row.root_message_id === null
        ? null
        : readThreadSummary(sql, row.conversation_id, row.root_message_id),
  };
}

export interface DeleteMessageInput {
  actingUserId: string;
  messageId: string;
}

export type DeleteMessageResult =
  | {
      status: "deleted";
      message: Message;
      /** Root's updated Thread summary when a Reply was deleted; null for a deleted root. */
      rootThread: ThreadSummary | null;
      /**
       * Mentioned Users whose Mentions were removed with the Message, for
       * targeted live Mention-count and Thread participation updates.
       */
      removedMentionUserIds: string[];
      /**
       * Remaining Pin count in the Conversation if the deleted Message was
       * pinned and auto-unpinned; null when the Message was not pinned.
       */
      unpinnedPinCount: number | null;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "message_not_found" }
  | { status: "not_author" }
  | { status: "message_deleted" };

/**
 * Tombstones one Message in place. Authorization:
 * - the author may delete their own Message while they still have Conversation
 *   access;
 * - an active Admin may delete any Message in a public Channel, whether or not
 *   they have joined it (public-Channel moderation), but Admins have no
 *   override in private Channels or DMs: there, only the author may delete,
 *   even when the Admin is a member or participant;
 * - any member of the Channel may delete the Message of a webhook or a bot, which has no
 *   author who could, or one who may not notice.
 *
 * Inaccessible private Channels and DMs return the same `not_found` outcome as
 * an unknown Conversation, and non-member public Channel callers receive
 * `member_required`. A Message that is already a Tombstone is rejected with
 * `message_deleted` (no second event and no state change). Deletion clears the
 * body, sets `deleted_at`, invokes the relation-cleanup hook in the same
 * transaction (including removing Attachment metadata and queuing R2 objects
 * for deletion), bumps the root's Thread version when a Reply is deleted (so
 * reply counts and last-reply metadata can decrease), preserves existing
 * Replies when a root is deleted, and leaves identity, sequence, and Thread
 * relation intact. An archived Channel allows deletion too: people must be able to
 * take back what they wrote. Callers run this inside one DO transaction and fan out
 * `message.deleted` after commit.
 */
export function deleteMessage(
  sql: DomainSqlStorage,
  input: DeleteMessageInput,
  nowMs: number = Date.now(),
): DeleteMessageResult {
  const row = findMessageAccessRow(sql, input.messageId);
  if (row === null) {
    return { status: "message_not_found" };
  }
  const access = checkConversationAccess(sql, row.conversation_id, input.actingUserId);

  const isAuthor = row.author_id === input.actingUserId;
  const audience = isActiveAdmin(sql, input.actingUserId)
    ? readConversationAudience(sql, row.conversation_id)
    : null;
  const isPublicChannelAdmin =
    audience?.kind === "channel" && audience.visibility === "public";

  const allowed =
    (access.status === "allowed" &&
      (isAuthor || isWebhookAuthor(row.author_id) || isBot(row.author_id))) ||
    (isPublicChannelAdmin && access.status !== "forbidden");
  if (!allowed) {
    return access.status === "allowed"
      ? { status: "not_author" }
      : { status: access.status };
  }
  if (row.deleted_at !== null) {
    return { status: "message_deleted" };
  }

  const deletedAt = new Date(nowMs).toISOString();
  sql.exec(
    "UPDATE messages SET body = '', deleted_at = ? WHERE id = ?",
    deletedAt,
    input.messageId,
  );
  const { removedMentionUserIds, unpinnedPinCount } = removeMessageRelations(
    sql,
    relationContext(row, deletedAt),
  );

  let rootThread: ThreadSummary | null = null;
  if (row.root_message_id !== null) {
    sql.exec(
      "UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?",
      row.root_message_id,
    );
    rootThread = readThreadSummary(sql, row.conversation_id, row.root_message_id);
  }

  return {
    status: "deleted",
    message: requireMessageById(sql, input.messageId, input.actingUserId),
    rootThread,
    removedMentionUserIds,
    unpinnedPinCount,
  };
}
