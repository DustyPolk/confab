/**
 * Conversation-level Pins (list, pin, unpin) against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Rules enforced:
 * - Reads (`listConversationPins`) enforce `checkConversationAccess` (ADR-0003:
 *   zero Admin override on private Channels or DMs; deactivated DMs remain
 *   readable by the active participant).
 * - Mutations (`pinMessage`, `unpinMessage`) enforce active Membership, the
 *   per-Member `pinToggle` rate limit, and `checkConversationPostAccess` (so
 *   deactivated DMs return `dm_participant_not_active` -> `409 member_not_active`).
 * - Only live (`deleted_at IS NULL`) Messages (root or Reply) belonging to the
 *   same Conversation may be pinned or unpinned: unknown or cross-Conversation
 *   Messages return `message_not_found`, and Tombstones return `message_deleted`.
 * - At most `MAX_PINS_PER_CONVERSATION` (25) Pins per Conversation are allowed,
 *   backed by Migration 16's `conversation_pins_limit` SQLite trigger.
 * - Repeated pins and unpins are idempotent (`already_pinned` / `removed: false`)
 *   and emit no realtime event when state did not change.
 * - `pinnedBy` carries only the email-free `MessageAuthor` / directory identity.
 */
import { deriveAvatar } from "../../shared/avatar";
import {
  MAX_PINS_PER_CONVERSATION,
  type ConversationPin,
  type MessageAuthor,
} from "../../shared/api";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import {
  checkConversationAccess,
  checkConversationPostAccess,
} from "./conversation-access";
import { MESSAGE_SELECT, toMessages, type MessageRow } from "./messages";
import { consumeRateLimit, pinToggleRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

type PinRow = MessageRow & {
  pinned_at: string;
  pinned_by_id: string;
  pinned_by_handle: string;
  pinned_by_display_name: string;
  pinned_by_avatar_id: string | null;
  root_sequence: number | null;
};

const PIN_JOIN_SELECT = `SELECT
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
    u.display_name AS author_display_name,
    u.avatar_id AS author_avatar_id,
    cp.pinned_at,
    pb.id AS pinned_by_id,
    pb.handle AS pinned_by_handle,
    pb.display_name AS pinned_by_display_name,
    pb.avatar_id AS pinned_by_avatar_id,
    root.sequence AS root_sequence
  FROM conversation_pins cp
  JOIN messages m ON m.id = cp.message_id
  JOIN users u ON u.id = m.author_id
  JOIN users pb ON pb.id = cp.pinned_by
  LEFT JOIN messages root ON root.id = m.root_message_id`;

function toPinnedByAuthor(row: PinRow): MessageAuthor {
  return {
    id: row.pinned_by_id,
    handle: row.pinned_by_handle,
    displayName: row.pinned_by_display_name,
    avatar: deriveAvatar(
      row.pinned_by_handle,
      row.pinned_by_display_name,
      row.pinned_by_avatar_id,
    ),
  };
}

function hydratePinRows(
  sql: DomainSqlStorage,
  rows: readonly PinRow[],
  viewerUserId: string,
): ConversationPin[] {
  if (rows.length === 0) {
    return [];
  }
  const messages = toMessages(sql, rows, viewerUserId);
  return rows.map((row, index) => ({
    message: messages[index]!,
    pinnedBy: toPinnedByAuthor(row),
    pinnedAt: row.pinned_at,
    rootSequence: row.root_sequence === null ? null : Number(row.root_sequence),
  }));
}

function countConversationPins(sql: DomainSqlStorage, conversationId: string): number {
  const row = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM conversation_pins WHERE conversation_id = ?",
      conversationId,
    )
    .one();
  return Number(row.count);
}

function readSinglePin(
  sql: DomainSqlStorage,
  conversationId: string,
  messageId: string,
  viewerUserId: string,
): ConversationPin | null {
  const rows = sql
    .exec<PinRow>(
      `${PIN_JOIN_SELECT}
        WHERE cp.conversation_id = ?
          AND cp.message_id = ?
          AND m.deleted_at IS NULL`,
      conversationId,
      messageId,
    )
    .toArray();
  return hydratePinRows(sql, rows, viewerUserId)[0] ?? null;
}

type TargetMessageRow = {
  id: string;
  deleted_at: string | null;
};

function findConversationMessageRow(
  sql: DomainSqlStorage,
  conversationId: string,
  messageId: string,
): TargetMessageRow | null {
  const row = sql
    .exec<TargetMessageRow>(
      `SELECT id, deleted_at
         FROM messages
        WHERE id = ? AND conversation_id = ?`,
      messageId,
      conversationId,
    )
    .toArray()[0];
  return row ?? null;
}

// Keep MESSAGE_SELECT referenced cleanly so column parity with PinRow stays obvious.
void MESSAGE_SELECT;

export interface ListConversationPinsInput {
  actingUserId: string;
  conversationId: string;
}

export type ListConversationPinsResult =
  | { status: "ok"; pins: ConversationPin[] }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Lists all pinned live Messages in a Conversation newest-pinned-first,
 * enforcing ADR-0003 Conversation membership.
 */
export function listConversationPins(
  sql: DomainSqlStorage,
  input: ListConversationPinsInput,
): ListConversationPinsResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const rows = sql
    .exec<PinRow>(
      `${PIN_JOIN_SELECT}
        WHERE cp.conversation_id = ?
          AND m.deleted_at IS NULL
        ORDER BY cp.pinned_at DESC, cp.message_id DESC`,
      input.conversationId,
    )
    .toArray();
  return {
    status: "ok",
    pins: hydratePinRows(sql, rows, input.actingUserId),
  };
}

export interface PinMessageInput {
  actingUserId: string;
  conversationId: string;
  messageId: string;
}

export type PinMessageResult =
  | { status: "pinned"; pin: ConversationPin; pinCount: number }
  | { status: "already_pinned"; pin: ConversationPin; pinCount: number }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "dm_participant_not_active" }
  | { status: "message_not_found" }
  | { status: "message_deleted" }
  | { status: "pin_limit_reached" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Pins a live Message (root or Reply) in a Conversation. Idempotent when
 * already pinned (`already_pinned`), capped at `MAX_PINS_PER_CONVERSATION`
 * (25), and throttled via the per-Member `pinToggle` policy.
 */
export function pinMessage(
  sql: DomainSqlStorage,
  input: PinMessageInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): PinMessageResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: pinToggleRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const access = checkConversationPostAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const target = findConversationMessageRow(sql, input.conversationId, input.messageId);
  if (target === null) {
    return { status: "message_not_found" };
  }
  if (target.deleted_at !== null) {
    return { status: "message_deleted" };
  }

  const existing = readSinglePin(sql, input.conversationId, input.messageId, input.actingUserId);
  if (existing !== null) {
    return {
      status: "already_pinned",
      pin: existing,
      pinCount: countConversationPins(sql, input.conversationId),
    };
  }

  const currentCount = countConversationPins(sql, input.conversationId);
  if (currentCount >= MAX_PINS_PER_CONVERSATION) {
    return { status: "pin_limit_reached" };
  }

  const pinnedAt = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO conversation_pins (conversation_id, message_id, pinned_by, pinned_at)
     VALUES (?, ?, ?, ?)`,
    input.conversationId,
    input.messageId,
    input.actingUserId,
    pinnedAt,
  );

  const pin = readSinglePin(sql, input.conversationId, input.messageId, input.actingUserId);
  if (pin === null) {
    throw new Error("Pin insert did not produce a readable ConversationPin.");
  }
  return {
    status: "pinned",
    pin,
    pinCount: currentCount + 1,
  };
}

export interface UnpinMessageInput {
  actingUserId: string;
  conversationId: string;
  messageId: string;
}

export type UnpinMessageResult =
  | { status: "ok"; removed: boolean; messageId: string; pinCount: number }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "dm_participant_not_active" }
  | { status: "message_not_found" }
  | { status: "message_deleted" }
  | { status: "rate_limited"; retryAfterSeconds: number };

/**
 * Removes a Pin from a live Message in a Conversation. Idempotent when the
 * Message is not currently pinned (`removed: false`), rejects foreign Messages
 * (`message_not_found`) and Tombstones (`message_deleted`), and throttles via
 * the shared per-Member `pinToggle` policy.
 */
export function unpinMessage(
  sql: DomainSqlStorage,
  input: UnpinMessageInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): UnpinMessageResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const rate = consumeRateLimit(
    sql,
    {
      bucket: pinToggleRateLimitBucket(input.actingUserId),
      maxAttempts: rateLimit.maxAttempts,
      windowSeconds: rateLimit.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const access = checkConversationPostAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }

  const target = findConversationMessageRow(sql, input.conversationId, input.messageId);
  if (target === null) {
    return { status: "message_not_found" };
  }
  if (target.deleted_at !== null) {
    return { status: "message_deleted" };
  }

  const wasPinned =
    sql
      .exec<{ present: number }>(
        `SELECT 1 AS present
           FROM conversation_pins
          WHERE conversation_id = ? AND message_id = ?`,
        input.conversationId,
        input.messageId,
      )
      .toArray().length > 0;

  if (wasPinned) {
    sql.exec(
      `DELETE FROM conversation_pins
        WHERE conversation_id = ? AND message_id = ?`,
      input.conversationId,
      input.messageId,
    );
  }

  return {
    status: "ok",
    removed: wasPinned,
    messageId: input.messageId,
    pinCount: countConversationPins(sql, input.conversationId),
  };
}
