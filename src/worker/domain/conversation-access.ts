/**
 * Conversation access checks shared by Message reads and sends (and extended
 * by ticket 09 for DMs and later content surfaces).
 *
 * Channel membership is the access boundary. An unknown Conversation and a
 * private Channel the caller does not belong to are indistinguishable
 * (`not_found`); a public Channel the caller has not joined returns
 * `member_required`. Admins receive no override. Deactivated Members receive
 * `forbidden` when a request reaches the DO directly, and callers run this
 * inside the Workspace DO transaction so access is always current.
 */
import type { ChannelVisibility } from "../../shared/api";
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

type ConversationLookupRow = {
  id: string;
  kind: string;
  visibility: string | null;
};

/**
 * Resolves whether `actingUserId` may read and post in a Conversation.
 * Channels require an active Channel membership row; `#general` is kept in
 * sync for active Members. DM participant access is added in ticket 09.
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

  // DM participant access is implemented in ticket 09 through this same helper.
  return { status: "not_found" };
}
