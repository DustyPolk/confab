/**
 * Thread reads and Reply sends against the Workspace DO database.
 *
 * A Thread is one root Message plus its single-level Replies. Callers run
 * these functions inside one DO `transactionSync`, so root validation,
 * idempotency lookups, per-Conversation sequence assignment, and Reply
 * insertion are atomic and concurrent Replies serialize.
 *
 * Rules enforced here:
 * - Conversation access is re-checked via the shared access helper: public
 *   Channel non-members get `member_required`; unknown Conversations, private
 *   Channels to non-members, and DMs to non-participants get `not_found`
 *   (Admins have no override);
 * - the Thread root must be an existing root Message (`root_message_id IS NULL`)
 *   in the requested Conversation; an unknown ID, a Reply ID, and a root from
 *   another Conversation are indistinguishable (`thread_not_found`);
 * - a Tombstoned root keeps its Thread readable, but cannot receive new
 *   Replies (`message_deleted`); a matching idempotent retry of a Reply that
 *   already exists still replays, while every new Reply is rejected;
 * - Replies share the Conversation sequence and idempotency rules with roots:
 *   a compatible retry returns the original Reply (`replayed`), while reusing
 *   a key for another Conversation, body, or root is `conflict`;
 * - Replies claim 0-10 pending Attachments owned by the sender atomically with
 *   the Reply insert and may be Attachment-only; a replay requires the same
 *   ordered Attachment list;
 * - Replies resolve structured direct Mentions from their body inside the same
 *   transaction, following the same active-Member/Conversation-access rules as
 *   roots; each Reply carries its own `mentions` list;
 * - each created or deleted Reply increments the root's `thread_version` so
 *   clients can order Thread metadata even when a Reply Tombstone lowers the
 *   live `replyCount`;
 * - Replies are normal Messages with `thread: null`; read paths attach the
 *   root's derived Thread summary, and Reply sends return the root's updated
 *   summary so clients can reconcile live metadata by `version`;
 * - a Reply author becomes a Thread participant initialized at their own Reply
 *   sequence (existing participants keep their position); Thread reads add the
 *   requester's viewer-specific `threadState`.
 */
import type { Message, ThreadReadState, ThreadSummary } from "../../shared/api";
import {
  isCompatibleMessageReplay,
  paginateBySequence,
} from "../../shared/messages";
import type { AttachmentClaimError } from "./attachments";
import { checkPendingAttachmentsForClaim, claimPendingAttachments } from "./attachments";
import { checkConversationAccess } from "./conversation-access";
import { insertMentionsForBody } from "./mentions";
import { registerMentionThreadParticipants } from "./mention-participation";
import {
  MESSAGE_SELECT,
  assignNextSequence,
  findMessageByClientKey,
  readThreadSummary,
  toMessage,
  toMessages,
  type MessageRow,
} from "./messages";
import { readThreadReadState, registerThreadParticipant } from "./read-state";

type RootLookupRow = {
  id: string;
  conversation_id: string;
  root_message_id: string | null;
  deleted_at: string | null;
};

/**
 * Resolves a Thread root: the Message must exist in `conversationId` and be a
 * root (`root_message_id IS NULL`). Tombstoned roots remain rows and keep
 * their Thread; callers inspect `deleted_at` to reject new Replies while still
 * allowing reads and idempotent replays.
 */
function findRootRow(
  sql: SqlStorage,
  conversationId: string,
  rootMessageId: string,
): RootLookupRow | null {
  const row = sql
    .exec<RootLookupRow>(
      `SELECT id, conversation_id, root_message_id, deleted_at
         FROM messages
        WHERE id = ? AND conversation_id = ?`,
      rootMessageId,
      conversationId,
    )
    .toArray()[0];
  if (row === undefined || row.root_message_id !== null) {
    return null;
  }
  return row;
}

export interface GetThreadInput {
  actingUserId: string;
  conversationId: string;
  rootMessageId: string;
  /** Sequence cursor: return Replies strictly older than this sequence. */
  beforeSequence: number | null;
  /** Validated page size (default 50, capped at 100 by the route). */
  limit: number;
}

export type GetThreadResult =
  | {
      status: "ok";
      root: Message;
      /** Replies newest-first by Conversation sequence (the UI reverses pages for display). */
      replies: Message[];
      nextCursor: string | null;
      replyCount: number;
      /** Conversation sequence counter at snapshot time (includes Replies). */
      latestSequence: number;
      /** Viewer-specific Thread participation and unread Reply state for the requester. */
      threadState: ThreadReadState;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "thread_not_found" };

/**
 * Reads one Thread page: the root Message with current Thread metadata plus a
 * newest-first page of its Replies paged by Conversation sequence. One
 * lookahead row determines whether older Replies exist; the cursor is the
 * oldest Reply sequence on the page, so the next page begins strictly before
 * it with no gaps or duplicates even though Reply sequences are non-contiguous.
 */
export function getThread(sql: SqlStorage, input: GetThreadInput): GetThreadResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const rootRow = sql
    .exec<MessageRow>(
      `${MESSAGE_SELECT}
        WHERE m.id = ? AND m.conversation_id = ?`,
      input.rootMessageId,
      input.conversationId,
    )
    .toArray()[0];
  if (rootRow === undefined || rootRow.root_message_id !== null) {
    return { status: "thread_not_found" };
  }
  const root = toMessage(sql, rootRow, input.actingUserId);

  const conversation = sql
    .exec<{ last_sequence: number }>(
      "SELECT last_sequence FROM conversations WHERE id = ?",
      input.conversationId,
    )
    .toArray()[0];
  if (conversation === undefined) {
    return { status: "not_found" };
  }

  const replyRows =
    input.beforeSequence === null
      ? sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id = ?
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.rootMessageId,
            input.limit + 1,
          )
          .toArray()
      : sql
          .exec<MessageRow>(
            `${MESSAGE_SELECT}
              WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.sequence < ?
              ORDER BY m.sequence DESC
              LIMIT ?`,
            input.conversationId,
            input.rootMessageId,
            input.beforeSequence,
            input.limit + 1,
          )
          .toArray();

  const page = paginateBySequence(
    toMessages(sql, replyRows, input.actingUserId),
    input.limit,
  );
  return {
    status: "ok",
    root,
    replies: page.items,
    nextCursor: page.nextCursor,
    replyCount: root.thread?.replyCount ?? 0,
    latestSequence: Number(conversation.last_sequence),
    threadState: readThreadReadState(sql, input.conversationId, input.rootMessageId, input.actingUserId),
  };
}

export interface SendReplyInput {
  actingUserId: string;
  conversationId: string;
  rootMessageId: string;
  /** Opaque Message ID generated by the Worker for a new Reply. */
  messageId: string;
  body: string;
  /** Ordered pending Attachment IDs to claim atomically with this Reply. */
  attachmentIds: string[];
  clientMessageId: string;
}

export type SendReplyResult =
  | { status: "created"; message: Message; thread: ThreadSummary }
  | { status: "replayed"; message: Message; thread: ThreadSummary }
  | { status: "invalid_attachments"; reason: AttachmentClaimError }
  | { status: "conflict" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "thread_not_found" }
  | { status: "message_deleted" };

/**
 * Sends one Reply to a root Message as the acting Conversation member. In one
 * transaction: re-check access, require a root in this Conversation, resolve an
 * existing Reply for `(author, client key)` as a replay or conflict, reject a
 * new Reply to a Tombstoned root, assign the next Conversation sequence, insert
 * the Reply with `root_message_id` set, and advance the root's Thread version.
 * The result carries the canonical Reply (`thread: null`) and the root's
 * updated Thread summary (current for a replay).
 */
export function sendReply(
  sql: SqlStorage,
  input: SendReplyInput,
  nowMs: number = Date.now(),
): SendReplyResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const root = findRootRow(sql, input.conversationId, input.rootMessageId);
  if (root === null) {
    return { status: "thread_not_found" };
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
          rootMessageId: input.rootMessageId,
          attachmentIds: input.attachmentIds,
        },
      )
    ) {
      return {
        status: "replayed",
        message: existing,
        thread: readThreadSummary(sql, input.conversationId, input.rootMessageId),
      };
    }
    return { status: "conflict" };
  }

  // A Tombstone accepts no new Replies; the read path stays available so the
  // Thread's existing Replies remain viewable.
  if (root.deleted_at !== null) {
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

  const sequence = assignNextSequence(sql, input.conversationId);
  if (sequence === null) {
    return { status: "not_found" };
  }
  const createdAt = new Date(nowMs).toISOString();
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
  const resolvedMentions = insertMentionsForBody(sql, {
    messageId: input.messageId,
    conversationId: input.conversationId,
    body: input.body,
    at: createdAt,
  });
  sql.exec(
    "UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?",
    input.rootMessageId,
  );
  // A Reply author becomes a Thread participant starting at their own Reply
  // sequence; an existing participant (for example the root author) keeps their
  // current read position and is never moved backward.
  registerThreadParticipant(sql, {
    rootMessageId: input.rootMessageId,
    conversationId: input.conversationId,
    userId: input.actingUserId,
    source: "reply_author",
    readSequence: sequence,
    nowMs,
  });
  // Members mentioned in this Reply become Thread participants immediately
  // before the Reply (position sequence - 1), so the mentioning Reply and later
  // Replies are unread while earlier Replies are not newly unread. The Reply
  // author registered above keeps their position, including on self-mentions.
  registerMentionThreadParticipants(sql, {
    rootMessageId: input.rootMessageId,
    conversationId: input.conversationId,
    mentioningSequence: sequence,
    userIds: resolvedMentions.map((mention) => mention.userId),
    nowMs,
  });

  const insertedRow = sql
    .exec<MessageRow>(`${MESSAGE_SELECT} WHERE m.id = ?`, input.messageId)
    .toArray()[0];
  if (insertedRow === undefined) {
    throw new Error("Reply insert did not produce a readable row.");
  }
  return {
    status: "created",
    message: toMessage(sql, insertedRow, input.actingUserId),
    thread: readThreadSummary(sql, input.conversationId, input.rootMessageId),
  };
}
