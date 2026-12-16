/**
 * Conversation access checks shared by Message reads and sends (and later
 * Thread, Reaction, Attachment, read-state, and realtime surfaces).
 *
 * Channel membership is the access boundary for Channels; fixed DM
 * participants are the access boundary for DMs. An unknown Conversation, a
 * private Channel the caller does not belong to, and a DM the caller does not
 * participate in are indistinguishable (`not_found`); a public Channel the
 * caller has not joined returns `member_required`. Admins receive no override.
 * Deactivated Members receive `forbidden` when a request reaches the DO
 * directly, and callers run this inside the Workspace DO transaction so access
 * is always current.
 */
import type { ChannelVisibility } from "../../shared/api";
import { isDirectMessageParticipant } from "../../shared/dm";
import { isActiveMember } from "./auth";

export type ConversationAccess =
  | {
      status: "allowed";
      conversationId: string;
      kind: "channel" | "dm";
      visibility: ChannelVisibility | null;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Conversation kind and Channel visibility, readable without membership so
 * public-Channel moderation can tell a public Channel apart from a private
 * Channel or DM. `null` for unknown Conversations.
 */
export type ConversationAudience =
  | { kind: "channel"; visibility: ChannelVisibility }
  | { kind: "dm" };

type ConversationLookupRow = {
  id: string;
  kind: string;
  visibility: string | null;
};

/** Reads a Conversation's kind and, for Channels, visibility; null when unknown. */
export function readConversationAudience(
  sql: SqlStorage,
  conversationId: string,
): ConversationAudience | null {
  const row = sql
    .exec<ConversationLookupRow>(
      `SELECT c.id, c.kind, ch.visibility
         FROM conversations c
         LEFT JOIN channels ch ON ch.conversation_id = c.id
        WHERE c.id = ?`,
      conversationId,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  if (row.kind === "channel") {
    if (row.visibility !== "public" && row.visibility !== "private") {
      return null;
    }
    return { kind: "channel", visibility: row.visibility };
  }
  if (row.kind === "dm") {
    return { kind: "dm" };
  }
  return null;
}

/**
 * Resolves whether `actingUserId` may read and post in a Conversation.
 * Channels require an active Channel membership row (`#general` is kept in
 * sync for active Members). DMs require the acting Member to be one of the
 * fixed two participants stored for the DM Conversation; deactivated
 * participants lose access while the other participant keeps access.
 */
export function checkConversationAccess(
  sql: SqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationAccess {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }

  const row = sql
    .exec<ConversationLookupRow>(
      `SELECT c.id, c.kind, ch.visibility
         FROM conversations c
         LEFT JOIN channels ch ON ch.conversation_id = c.id
        WHERE c.id = ?`,
      conversationId,
    )
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }

  if (row.kind === "channel") {
    if (row.visibility !== "public" && row.visibility !== "private") {
      return { status: "not_found" };
    }
    const membership = sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM channel_members WHERE conversation_id = ? AND user_id = ?",
        conversationId,
        actingUserId,
      )
      .toArray();
    if (membership.length > 0) {
      return {
        status: "allowed",
        conversationId: row.id,
        kind: "channel",
        visibility: row.visibility,
      };
    }
    return row.visibility === "private" ? { status: "not_found" } : { status: "member_required" };
  }

  if (row.kind === "dm") {
    const dm = sql
      .exec<{ user_low_id: string; user_high_id: string }>(
        "SELECT user_low_id, user_high_id FROM dm_conversations WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0];
    if (dm === undefined) {
      return { status: "not_found" };
    }
    const pair = { userLowId: dm.user_low_id, userHighId: dm.user_high_id };
    if (!isDirectMessageParticipant(pair, actingUserId)) {
      return { status: "not_found" };
    }
    return { status: "allowed", conversationId: row.id, kind: "dm", visibility: null };
  }

  return { status: "not_found" };
}
