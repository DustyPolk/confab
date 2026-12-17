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
  Message,
  MessageAuthor,
  MessageMention,
  ReactionSummary,
  ThreadSummary,
} from "../../shared/api";
import {
  isCompatibleMessageReplay,
  paginateBySequence,
} from "../../shared/messages";
import { buildReactionsByMessage } from "../../shared/reactions";
import type { AttachmentClaimError } from "./attachments";
import {
  checkPendingAttachmentsForClaim,
  claimPendingAttachments,
  listMessageAttachments,
  messageHasAttachments,
} from "./attachments";
import { isActiveAdmin } from "./auth";
import {
  checkConversationAccess,
  readConversationAudience,
} from "./conversation-access";
import {
  insertMentionsForBody,
  readMentionsByMessage,
  readMentionsForMessage,
} from "./mentions";
import { registerMentionThreadParticipants } from "./mention-participation";
import {
  reconcileMessageRelations,
  removeMessageRelations,
  type MessageRelationContext,
} from "./message-relations";
import {
  readThreadViewerStates,
  registerThreadParticipant,
  type ThreadViewerState,
} from "./read-state";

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
  author_handle: string;
  author_display_name: string;
};

export const MESSAGE_SELECT = `SELECT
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
    u.handle AS author_handle,
    u.display_name AS author_display_name
  FROM messages m
  JOIN users u ON u.id = m.author_id`;

type AuthorColumns = {
  author_id: string;
  author_handle: string;
  author_display_name: string;
};

/** Builds the email-free author reference attached to a Message or Thread summary. */
function toMessageAuthor(row: AuthorColumns): MessageAuthor {
  return {
    id: row.author_id,
    handle: row.author_handle,
    displayName: row.author_display_name,
    avatar: deriveAvatar(row.author_handle, row.author_display_name),
  };
}

type ReplyCountRow = { reply_count: number };

type LatestReplyRow = {
  created_at: string;
  author_id: string;
  author_handle: string;
  author_display_name: string;
};

/**
 * Reads the derived Thread summary for one root Message inside `conversationId`.
 * `replyCount` counts non-Tombstone Replies; `lastReplyAt`/`lastReplyAuthor`
 * identify the non-Tombstone Reply with the highest Conversation sequence,
 * since ordering is always by sequence and timestamps are informative.
 * Tombstoned Replies stay in the Thread as readable placeholders but are
 * excluded from the count and last-reply metadata. `version` is the root's
 * monotonic Thread revision, incremented by every Reply creation and deletion
 * so clients can order snapshots even when `replyCount` decreases.
 */
export function readThreadSummary(
  sql: SqlStorage,
  conversationId: string,
  rootMessageId: string,
): ThreadSummary {
  const versionRow = sql
    .exec<{ thread_version: number }>(
      "SELECT thread_version FROM messages WHERE id = ? AND conversation_id = ?",
      rootMessageId,
      conversationId,
    )
    .toArray()[0];
  const version = Number(versionRow?.thread_version ?? 0);
  const countRow = sql
    .exec<ReplyCountRow>(
      `SELECT COUNT(*) AS reply_count
         FROM messages
        WHERE conversation_id = ? AND root_message_id = ? AND deleted_at IS NULL`,
      conversationId,
      rootMessageId,
    )
    .toArray()[0];
  const replyCount = Number(countRow?.reply_count ?? 0);
  if (replyCount === 0) {
    return { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version };
  }
  const latest = sql
    .exec<LatestReplyRow>(
      `SELECT
         m.created_at,
         m.author_id,
         u.handle AS author_handle,
         u.display_name AS author_display_name
       FROM messages m
       JOIN users u ON u.id = m.author_id
      WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL
      ORDER BY m.sequence DESC
      LIMIT 1`,
      conversationId,
      rootMessageId,
    )
    .toArray()[0];
  if (latest === undefined) {
    throw new Error("Thread reply count without a newest Reply.");
  }
  return {
    replyCount,
    lastReplyAt: latest.created_at,
    lastReplyAuthor: toMessageAuthor(latest),
    version,
  };
}

type ReactionJoinRow = {
  message_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
  handle: string;
  display_name: string;
};

/**
 * Reads Reaction rows for a set of Messages in one query and aggregates them
 * into deterministic viewer-aware summaries. Rows for Tombstones are absent
 * (deletion clears them); callers still pass `[]` for Tombstones explicitly.
 *
 * Queries are chunked because the Workspace DO's SQLite binding caps bound
 * parameters per query at 100; a 100-Message page with its lookahead row needs
 * 101 IDs, so batches stay comfortably below that limit.
 */
function readReactionsByMessage(
  sql: SqlStorage,
  messageIds: readonly string[],
  viewerUserId: string,
): Map<string, ReactionSummary[]> {
  const summaries = new Map<string, ReactionSummary[]>();
  if (messageIds.length === 0) {
    return summaries;
  }
  const batchSize = 50;
  for (let start = 0; start < messageIds.length; start += batchSize) {
    const batch = messageIds.slice(start, start + batchSize);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = sql
      .exec<ReactionJoinRow>(
        `SELECT r.message_id, r.user_id, r.emoji, r.created_at, u.handle, u.display_name
           FROM message_reactions r
           JOIN users u ON u.id = r.user_id
          WHERE r.message_id IN (${placeholders})`,
        ...batch,
      )
      .toArray();
    const batchSummaries = buildReactionsByMessage(
      rows.map((row) => ({
        messageId: row.message_id,
        userId: row.user_id,
        emoji: row.emoji,
        createdAt: row.created_at,
        handle: row.handle,
        displayName: row.display_name,
      })),
      viewerUserId,
    );
    for (const [messageId, batchList] of batchSummaries) {
      summaries.set(messageId, batchList);
    }
  }
  return summaries;
}

/**
 * Maps a selected Message row and its already-computed Reaction summary,
 * structured Mentions, and viewer-specific Thread fields to its canonical DTO,
 * attaching Thread metadata for roots. Tombstones always expose
 * `attachments: []`, `reactions: []`, and `mentions: []`, and keep their last
 * `reactionsVersion`. Viewer-specific Thread fields are populated on roots from
 * `viewerThreadState`; Replies always carry `threadParticipant: false` and
 * `unreadReplyCount: 0` (their parent Thread state is exposed by
 * `ThreadResponse.threadState`).
 */
function buildMessageDto(
  sql: SqlStorage,
  row: MessageRow,
  reactions: ReactionSummary[],
  mentions: MessageMention[],
  viewerThreadState: ThreadViewerState,
): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sequence: Number(row.sequence),
    author: toMessageAuthor(row),
    body: row.body,
    attachments:
      row.deleted_at === null ? listMessageAttachments(sql, row.id) : [],
    mentions: row.deleted_at === null ? mentions : [],
    clientMessageId: row.client_message_id,
    rootMessageId: row.root_message_id,
    thread:
      row.root_message_id === null
        ? readThreadSummary(sql, row.conversation_id, row.id)
        : null,
    reactions: row.deleted_at === null ? reactions : [],
    reactionsVersion: Number(row.reactions_version),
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
 * reading its Reaction summary (`reactedByMe` is viewer-specific; reactors are
 * always email-free).
 */
export function toMessage(
  sql: SqlStorage,
  row: MessageRow,
  viewerUserId: string,
): Message {
  const reactions =
    row.deleted_at === null
      ? (readReactionsByMessage(sql, [row.id], viewerUserId).get(row.id) ?? [])
      : [];
  const mentions = row.deleted_at === null ? readMentionsForMessage(sql, row.id) : [];
  const viewerThreadState =
    row.root_message_id === null
      ? (readThreadViewerStates(sql, row.conversation_id, [row.id], viewerUserId).get(row.id) ??
        NO_THREAD_VIEWER_STATE)
      : NO_THREAD_VIEWER_STATE;
  return buildMessageDto(sql, row, reactions, mentions, viewerThreadState);
}

/**
 * Maps a page of selected Message rows to canonical DTOs for `viewerUserId`,
 * loading all Reaction rows for the page in one query.
 */
export function toMessages(
  sql: SqlStorage,
  rows: readonly MessageRow[],
  viewerUserId: string,
): Message[] {
  const liveIds = rows
    .filter((row) => row.deleted_at === null)
    .map((row) => row.id);
  const reactionsByMessage = readReactionsByMessage(sql, liveIds, viewerUserId);
  const mentionsByMessage = readMentionsByMessage(sql, liveIds);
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
      sql,
      row,
      row.deleted_at === null ? (reactionsByMessage.get(row.id) ?? []) : [],
      row.deleted_at === null ? (mentionsByMessage.get(row.id) ?? []) : [],
      viewerStates.get(row.id) ?? NO_THREAD_VIEWER_STATE,
    ),
  );
}

/**
 * Reads one canonical Message by its opaque ID for `viewerUserId`, or null
 * when it does not exist. Reaction summaries are viewer-specific.
 */
export function findMessageById(
  sql: SqlStorage,
  messageId: string,
  viewerUserId: string,
): Message | null {
  const row = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, messageId)
    .toArray()[0];
  return row === undefined ? null : toMessage(sql, row, viewerUserId);
}

/**
 * Assigns and persists the next per-Conversation sequence inside the caller's
 * transaction. Returns null when the Conversation row does not exist.
 */
export function assignNextSequence(sql: SqlStorage, conversationId: string): number | null {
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
  /** Sequence cursor: return root Messages strictly older than this sequence. */
  beforeSequence: number | null;
  /** Validated page size (default 50, capped at 100 by the route). */
  limit: number;
}

export type ListMessagesResult =
  | {
      status: "ok";
      messages: Message[];
      nextCursor: string | null;
      /** Conversation sequence counter at snapshot time (includes Replies). */
      latestSequence: number;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Lists main-timeline root Messages for a Conversation member, newest-first by
 * sequence. One lookahead row determines whether older Messages exist; the
 * returned cursor is the oldest root sequence on the page so the next page
 * begins strictly before it with no gaps or duplicates. Replies consume
 * Conversation sequences, so root sequences are not contiguous; `latestSequence`
 * exposes the Conversation frontier for client gap detection.
 */
export function listMessages(sql: SqlStorage, input: ListMessagesInput): ListMessagesResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const rows =
    input.beforeSequence === null
      ? sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id IS NULL
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.limit + 1,
          )
          .toArray()
      : sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.sequence < ?
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.beforeSequence,
            input.limit + 1,
          )
          .toArray();

  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      input.conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return { status: "not_found" };
  }

  const page = paginateBySequence(toMessages(sql, rows, input.actingUserId), input.limit);
  return {
    status: "ok",
    messages: page.items,
    nextCursor: page.nextCursor,
    latestSequence: Number(conversation.last_sequence),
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
}

export type SendMessageResult =
  | { status: "created"; message: Message }
  | { status: "replayed"; message: Message }
  | { status: "invalid_attachments"; reason: AttachmentClaimError }
  | { status: "conflict" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Returns the stored Message for an author's client idempotency key, across
 * all Conversations, or null when the key is unused. The DM and Reply send
 * paths check this before writing so reusing a key for another target is a
 * conflict rather than a duplicate. Root Messages carry their current derived
 * Thread metadata; Replies carry `thread: null`.
 */
export function findMessageByClientKey(
  sql: SqlStorage,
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

/**
 * Sends one root Message as the acting Member. In one transaction: re-check
 * access, resolve an existing Message for `(author, client key)` as an
 * idempotent replay or conflict, validate and claim every referenced pending
 * Attachment owned by the sender, then assign the next sequence, insert, link
 * the Attachments, and resolve/store structured Mentions from the body. Any
 * claim failure returns before any write, so failed attempts are atomic.
 * The returned DTO carries the root's derived Thread metadata, which is empty
 * for a new root and current for an idempotent replay.
 */
export function sendMessage(
  sql: SqlStorage,
  input: SendMessageInput,
  nowMs: number = Date.now(),
): SendMessageResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const existing = findMessageByClientKey(sql, input.actingUserId, input.clientMessageId);
  if (existing !== null) {
    if (
      isCompatibleMessageReplay(
        {
          conversationId: existing.conversationId,
          body: existing.body,
          rootMessageId: existing.rootMessageId,
          attachmentIds: existing.attachments.map((attachment) => attachment.id),
        },
        {
          conversationId: input.conversationId,
          body: input.body,
          rootMessageId: null,
          attachmentIds: input.attachmentIds,
        },
      )
    ) {
      return { status: "replayed", message: existing };
    }
    return { status: "conflict" };
  }

  const claim = checkPendingAttachmentsForClaim(sql, {
    uploaderId: input.actingUserId,
    attachmentIds: input.attachmentIds,
    nowMs,
  });
  if (!claim.ok) {
    return { status: "invalid_attachments", reason: claim.reason };
  }

  const sequence = assignNextSequence(sql, input.conversationId);
  if (sequence === null) {
    return { status: "not_found" };
  }
  const createdAt = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO messages (
       id, conversation_id, author_id, sequence, body, client_message_id,
       root_message_id, created_at, edited_at, deleted_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)`,
    input.messageId,
    input.conversationId,
    input.actingUserId,
    sequence,
    input.body,
    input.clientMessageId,
    createdAt,
  );
  claimPendingAttachments(sql, {
    uploaderId: input.actingUserId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    attachmentIds: input.attachmentIds,
    nowMs,
  });
  const resolvedMentions = insertMentionsForBody(sql, {
    messageId: input.messageId,
    conversationId: input.conversationId,
    body: input.body,
    at: createdAt,
  });
  // A root author becomes a Thread participant starting at the root sequence;
  // the root is a new row, so this always inserts.
  registerThreadParticipant(sql, {
    rootMessageId: input.messageId,
    conversationId: input.conversationId,
    userId: input.actingUserId,
    source: "root_author",
    readSequence: sequence,
    nowMs,
  });
  // Members mentioned in the root become Thread participants immediately
  // before the root (position root - 1); the root author registered above keeps
  // the root sequence even when they mention themselves.
  registerMentionThreadParticipants(sql, {
    rootMessageId: input.messageId,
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
 * Timestamp of the newest root Message in a Conversation, used for sidebar
 * `lastActivityAt`; null while the Conversation has no root Messages. Replies
 * do not change `lastActivityAt`, so Thread activity never reorders sidebars
 * or counts as Conversation activity; ticket 15/17 add root/thread unread
 * indicators instead.
 */
export function latestRootMessageCreatedAt(sql: SqlStorage, conversationId: string): string | null {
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
  sql: SqlStorage,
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
  sql: SqlStorage,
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
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "message_not_found" }
  | { status: "not_author" }
  | { status: "message_deleted" };

/**
 * Edits one Message in place as its author. The acting Member must still have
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
  sql: SqlStorage,
  input: EditMessageInput,
  nowMs: number = Date.now(),
): EditMessageResult {
  const row = findMessageAccessRow(sql, input.messageId);
  if (row === null) {
    return { status: "message_not_found" };
  }
  const access = checkConversationAccess(sql, row.conversation_id, input.actingUserId);
  if (access.status !== "allowed") {
    return { status: access.status };
  }
  if (row.author_id !== input.actingUserId) {
    return { status: "not_author" };
  }
  if (row.deleted_at !== null) {
    return { status: "message_deleted" };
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
 *   even when the Admin is a member or participant.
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
 * relation intact. Callers run this inside one DO transaction and fan out
 * `message.deleted` after commit.
 */
export function deleteMessage(
  sql: SqlStorage,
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
    (access.status === "allowed" && isAuthor) ||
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
  const removedMentionUserIds = removeMessageRelations(sql, relationContext(row, deletedAt));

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
  };
}
