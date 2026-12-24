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
import { paginateBySequence } from "../../shared/messages";
import type { RateLimitConfig } from "../config";
import type { AttachmentClaimError } from "./attachments";
import { isActiveMember } from "./auth";
import {
  checkConversationAccess,
  checkConversationPostAccess,
} from "./conversation-access";
import {
  MESSAGE_SELECT,
  insertMessageInConversation,
  readThreadSummary,
  toMessage,
  toMessages,
  type MessageRow,
} from "./messages";
import { consumeRateLimit, messageSendRateLimitBucket } from "./rate-limit";
import { readThreadReadState } from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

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
  sql: DomainSqlStorage,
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
export function getThread(sql: DomainSqlStorage, input: GetThreadInput): GetThreadResult {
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
  /**
   * How far the author had read when they wrote it, if that was not just now.
   * A new participant starts there, so that later Replies stay unread.
   */
  seenSequence?: number;
}

export type SendReplyResult =
  | { status: "created"; message: Message; thread: ThreadSummary }
  | { status: "replayed"; message: Message; thread: ThreadSummary }
  | { status: "invalid_attachments"; reason: AttachmentClaimError }
  | { status: "conflict" }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "dm_participant_not_active" }
  | { status: "archived" }
  | { status: "thread_not_found" }
  | { status: "message_deleted" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Sends one Reply to a root Message as the acting Conversation member. In one
 * transaction: re-check active Membership, consume the shared per-Member
 * `messageSend` rate limit, re-check Conversation post access, require a root
 * in this Conversation, resolve an existing Reply for `(author, client key)`
 * as a replay or conflict, reject a new Reply to a Tombstoned root, assign the
 * next Conversation sequence, insert the Reply with `root_message_id` set, and
 * advance the root's Thread version. The result carries the canonical Reply
 * (`thread: null`) and the root's updated Thread summary (current for a replay).
 */
export function sendReply(
  sql: DomainSqlStorage,
  input: SendReplyInput,
  /** Null for a Message whose sending was counted earlier. */
  rateLimit: RateLimitConfig | null,
  nowMs: number = Date.now(),
): SendReplyResult {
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
  const root = findRootRow(sql, input.conversationId, input.rootMessageId);
  if (root === null) {
    return { status: "thread_not_found" };
  }

  const inserted = insertMessageInConversation(
    sql,
    {
      actingUserId: input.actingUserId,
      conversationId: input.conversationId,
      rootMessageId: input.rootMessageId,
      rootDeleted: root.deleted_at !== null,
      messageId: input.messageId,
      body: input.body,
      attachmentIds: input.attachmentIds,
      clientMessageId: input.clientMessageId,
      seenSequence: input.seenSequence,
    },
    nowMs,
  );
  if (inserted.status === "created" || inserted.status === "replayed") {
    return {
      status: inserted.status,
      message: inserted.message,
      thread: readThreadSummary(sql, input.conversationId, input.rootMessageId),
    };
  }
  return inserted;
}
