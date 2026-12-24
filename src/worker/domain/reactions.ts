/**
 * Reaction mutations (add and remove) against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`, so target
 * resolution, the idempotency check, the Reaction write, and the Message's
 * `reactions_version` bump are atomic. Rules enforced here:
 *
 * - access is re-checked through the shared Conversation access helper exactly
 *   like Message edits and deletes: an unknown Message is `message_not_found`;
 *   an inaccessible private Channel or DM (including for Admins) is the
 *   indistinguishable `not_found`; a public Channel non-member is
 *   `member_required`; no Admin override exists and Admins cannot remove other
 *   Members' Reactions;
 * - Reactions are allowed on any non-Tombstone Message, roots and Replies,
 *   Channels and DMs; a Tombstoned Message rejects both add and remove with
 *   `message_deleted`;
 * - `(message_id, user_id, emoji)` is unique: adding an existing tuple is an
 *   idempotent no-op (`changed: false`) that consumes no revision and emits no
 *   realtime event; multiple distinct emoji per Member per Message are allowed;
 * - removing a missing own tuple is an idempotent no-op; removal deletes only
 *   the acting Member's own tuple (other Members' rows for the same emoji stay);
 * - every changed add/remove increments the Message's monotonic
 *   `reactions_version` in the same transaction, so clients can order snapshots
 *   and `reaction.updated` events;
 * - the returned canonical Message carries the updated Reaction summary computed
 *   for the acting Member (`reactedByMe` is viewer-specific).
 *
 * Emoji validity is validated at the HTTP boundary by the shared
 * `validateReactionEmoji` rule before this module runs. Whether a Custom emoji
 * exists is checked here, and by a trigger of Migration 46.
 */
import type { Message } from "../../shared/api";
import { customEmojiNameIn } from "../../shared/custom-emoji";
import { MAX_DISTINCT_REACTIONS_PER_MESSAGE } from "../../shared/reactions";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import { checkConversationChangeAccess } from "./conversation-access";
import { customEmojiExists } from "./custom-emoji";
import {
  findMessageAccessRow,
  findMessageById,
  type MessageAccessRow,
} from "./messages";
import { consumeRateLimit, reactionToggleRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

export interface AddReactionInput {
  actingUserId: string;
  messageId: string;
  emoji: string;
}

export interface RemoveReactionInput {
  actingUserId: string;
  messageId: string;
  emoji: string;
}

export type ReactionMutationResult =
  | {
      status: "ok";
      /** True when a Reaction row was written or removed; false for an idempotent no-op. */
      changed: boolean;
      /** Canonical Message for the acting Member with the current Reaction summary. */
      message: Message;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "message_not_found" }
  | { status: "message_deleted" }
  | { status: "archived" }
  | { status: "rate_limited"; retryAfterSeconds: number };

export type AddReactionResult =
  | ReactionMutationResult
  | { status: "reaction_limit_reached" }
  /** `:name:` of a Custom emoji that doesn't exist, or no longer. */
  | { status: "unknown_emoji" };
export type RemoveReactionResult = ReactionMutationResult;

export type MessageForChangeRefusal =
  | "forbidden"
  | "not_found"
  | "member_required"
  | "archived"
  | "message_not_found"
  | "message_deleted";

type TargetResolution =
  | { ok: true; row: MessageAccessRow }
  | { ok: false; status: MessageForChangeRefusal };

/**
 * Resolves the Message to react to, or whose Poll to vote in, in the established authorization order: unknown
 * Message, then Conversation access, then Tombstone state. Access is checked
 * against the Message's own Conversation, so a Message ID from another
 * Conversation cannot be mutated across the access boundary.
 */
export function resolveMessageForChange(
  sql: DomainSqlStorage,
  messageId: string,
  actingUserId: string,
): TargetResolution {
  const row = findMessageAccessRow(sql, messageId);
  if (row === null) {
    return { ok: false, status: "message_not_found" };
  }
  const access = checkConversationChangeAccess(sql, row.conversation_id, actingUserId);
  if (access.status !== "allowed") {
    return { ok: false, status: access.status };
  }
  if (row.deleted_at !== null) {
    return { ok: false, status: "message_deleted" };
  }
  return { ok: true, row };
}

function reactionExists(
  sql: DomainSqlStorage,
  messageId: string,
  userId: string,
  emoji: string,
): boolean {
  return (
    sql
      .exec<{ present: number }>(
        `SELECT 1 AS present
           FROM message_reactions
          WHERE message_id = ? AND user_id = ? AND emoji = ?`,
        messageId,
        userId,
        emoji,
      )
      .toArray().length > 0
  );
}

function emojiPresentOnMessage(
  sql: DomainSqlStorage,
  messageId: string,
  emoji: string,
): boolean {
  return (
    sql
      .exec<{ present: number }>(
        `SELECT 1 AS present
           FROM message_reactions
          WHERE message_id = ? AND emoji = ?
          LIMIT 1`,
        messageId,
        emoji,
      )
      .toArray().length > 0
  );
}

function distinctReactionEmojiCount(sql: DomainSqlStorage, messageId: string): number {
  const row = sql
    .exec<{ count: number }>(
      `SELECT COUNT(DISTINCT emoji) AS count
         FROM message_reactions
        WHERE message_id = ?`,
      messageId,
    )
    .one();
  return Number(row.count);
}

function bumpReactionsVersion(sql: DomainSqlStorage, messageId: string): void {
  sql.exec(
    "UPDATE messages SET reactions_version = reactions_version + 1 WHERE id = ?",
    messageId,
  );
}

function readableMessageForViewer(
  sql: DomainSqlStorage,
  messageId: string,
  viewerUserId: string,
): Message {
  const message = findMessageById(sql, messageId, viewerUserId);
  if (message === null) {
    throw new Error("Reaction mutation did not produce a readable Message.");
  }
  return message;
}

/**
 * Adds the acting Member's Reaction for `emoji` on a non-Tombstone Message.
 * Enforces the per-Member `reactionToggle` rate limit and the per-Message cap
 * of `MAX_DISTINCT_REACTIONS_PER_MESSAGE` (50) distinct emoji (backed by
 * Migration 15's SQLite trigger); reacting with an already-present emoji by
 * another Member remains allowed at 50 distinct emoji. Adding an existing
 * `(Message, Member, emoji)` tuple is an idempotent no-op with
 * `changed: false`; a new tuple inserts the row and bumps the Message's
 * `reactions_version` inside the caller's transaction. Callers fan out
 * `reaction.updated` after commit only when `changed` is true.
 */
export function addReaction(
  sql: DomainSqlStorage,
  input: AddReactionInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): AddReactionResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: reactionToggleRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const target = resolveMessageForChange(sql, input.messageId, input.actingUserId);
  if (!target.ok) {
    return { status: target.status };
  }
  if (reactionExists(sql, input.messageId, input.actingUserId, input.emoji)) {
    return {
      status: "ok",
      changed: false,
      message: readableMessageForViewer(sql, input.messageId, input.actingUserId),
    };
  }
  const customName = customEmojiNameIn(input.emoji);
  if (customName !== null && !customEmojiExists(sql, customName)) {
    return { status: "unknown_emoji" };
  }
  if (
    !emojiPresentOnMessage(sql, input.messageId, input.emoji) &&
    distinctReactionEmojiCount(sql, input.messageId) >= MAX_DISTINCT_REACTIONS_PER_MESSAGE
  ) {
    return { status: "reaction_limit_reached" };
  }
  sql.exec(
    `INSERT INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    input.messageId,
    target.row.conversation_id,
    input.actingUserId,
    input.emoji,
    new Date(nowMs).toISOString(),
  );
  bumpReactionsVersion(sql, input.messageId);
  return {
    status: "ok",
    changed: true,
    message: readableMessageForViewer(sql, input.messageId, input.actingUserId),
  };
}

/**
 * Removes the acting Member's own Reaction for `emoji` from a non-Tombstone
 * Message. Enforces the shared per-Member `reactionToggle` rate limit. Only
 * the `(Message, acting Member, emoji)` tuple is deleted; other Members' rows
 * for the same emoji stay, and Admins get no removal override. Removing a
 * missing own tuple is an idempotent no-op with `changed: false`. Callers fan
 * out `reaction.updated` after commit only when `changed` is true.
 */
export function removeReaction(
  sql: DomainSqlStorage,
  input: RemoveReactionInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RemoveReactionResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: reactionToggleRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const target = resolveMessageForChange(sql, input.messageId, input.actingUserId);
  if (!target.ok) {
    return { status: target.status };
  }
  if (!reactionExists(sql, input.messageId, input.actingUserId, input.emoji)) {
    return {
      status: "ok",
      changed: false,
      message: readableMessageForViewer(sql, input.messageId, input.actingUserId),
    };
  }
  sql.exec(
    `DELETE FROM message_reactions
      WHERE message_id = ? AND user_id = ? AND emoji = ?`,
    input.messageId,
    input.actingUserId,
    input.emoji,
  );
  bumpReactionsVersion(sql, input.messageId);
  return {
    status: "ok",
    changed: true,
    message: readableMessageForViewer(sql, input.messageId, input.actingUserId),
  };
}
