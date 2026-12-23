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
import { directMessageCounterpartId } from "../../shared/dm";
import { isActiveMember } from "./auth";
import type { DomainSqlStorage } from "./sql-storage";

export type ConversationAccess =
  | {
      status: "allowed";
      conversationId: string;
      kind: "channel";
      visibility: ChannelVisibility;
      /** Members can still read an archived Channel, but change nothing in it. */
      archived: boolean;
    }
  | {
      status: "allowed";
      conversationId: string;
      kind: "dm";
      visibility: null;
      counterpartUserId: string;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

export type ConversationChangeAccess = ConversationAccess | { status: "archived" };

export type ConversationPostAccess =
  | ConversationChangeAccess
  | { status: "dm_participant_not_active" };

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
  archived_at: string | null;
};

/** Reads a Conversation's kind and, for Channels, visibility; null when unknown. */
export function readConversationAudience(
  sql: DomainSqlStorage,
  conversationId: string,
): ConversationAudience | null {
  const row = sql
    .exec<ConversationLookupRow>(
      `SELECT c.id, c.kind, ch.visibility, ch.archived_at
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
 * Resolves whether `actingUserId` may read a Conversation. What changes something in it
 * asks `checkConversationChangeAccess` or `checkConversationPostAccess` instead.
 * Channels require an active Channel membership row (`#general` is kept in
 * sync for active Members). DMs require the acting Member to be one of the
 * fixed two participants stored for the DM Conversation; deactivated
 * participants lose access while the other participant keeps access.
 * `readConversationMembers` restates this rule in set-based SQL; the
 * "lists exactly the Users the per-User access check allows" test in
 * test/unit/fanout-reads.test.ts keeps the two equal.
 */
export function checkConversationAccess(
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationAccess {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }

  const row = sql
    .exec<ConversationLookupRow>(
      `SELECT c.id, c.kind, ch.visibility, ch.archived_at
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
        archived: row.archived_at !== null,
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
    const counterpartUserId = directMessageCounterpartId(pair, actingUserId);
    if (counterpartUserId === null) {
      return { status: "not_found" };
    }
    return {
      status: "allowed",
      conversationId: row.id,
      kind: "dm",
      visibility: null,
      counterpartUserId,
    };
  }

  return { status: "not_found" };
}

/** A Conversation's attached Users, read in one query. */
export interface ConversationMembers {
  /**
   * Every User attached to the Conversation whatever their Membership status:
   * the Channel's membership rows, or both DM participants. Realtime fanout
   * looks up these Users' sockets, so a deactivated member's open socket is
   * still revoked. Never an access decision.
   */
  readonly all: readonly string[];
  /** The Users for whom `checkConversationAccess` returns `allowed`. */
  readonly withAccess: ReadonlySet<string>;
}

/**
 * Reads a Conversation's members and which of them have access: active
 * Members with a Channel membership row, or the active participants of a DM.
 * Realtime fanout uses this to check every connected User against one
 * snapshot in a constant number of queries. Mirrors `checkConversationAccess`
 * (deriving it from that would cost one query set per User); the parity test
 * "lists exactly the Users the per-User access check allows" guards drift.
 */
export function readConversationMembers(
  sql: DomainSqlStorage,
  conversationId: string,
): ConversationMembers {
  const audience = readConversationAudience(sql, conversationId);
  if (audience === null) {
    return { all: [], withAccess: new Set() };
  }
  const rows =
    audience.kind === "channel"
      ? sql
          .exec<{ user_id: string; status: string | null }>(
            `SELECT cm.user_id, ms.status
               FROM channel_members cm
               LEFT JOIN memberships ms ON ms.user_id = cm.user_id
              WHERE cm.conversation_id = ?`,
            conversationId,
          )
          .toArray()
      : sql
          .exec<{ user_id: string; status: string | null }>(
            `SELECT dm.user_low_id AS user_id, ms.status
               FROM dm_conversations dm
               LEFT JOIN memberships ms ON ms.user_id = dm.user_low_id
              WHERE dm.conversation_id = ?
             UNION ALL
             SELECT dm.user_high_id AS user_id, ms.status
               FROM dm_conversations dm
               LEFT JOIN memberships ms ON ms.user_id = dm.user_high_id
              WHERE dm.conversation_id = ?`,
            conversationId,
            conversationId,
          )
          .toArray();
  return {
    all: rows.map((row) => row.user_id),
    withAccess: new Set(rows.filter((row) => row.status === "active").map((row) => row.user_id)),
  };
}

/**
 * Resolves whether `actingUserId` may change something in a Conversation: Messages,
 * Reactions, Pins, or Channel content. An archived Channel is read-only for everyone.
 * That it is archived is said only to those who may read it.
 */
export function checkConversationChangeAccess(
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationChangeAccess {
  const access = checkConversationAccess(sql, conversationId, actingUserId);
  return access.status === "allowed" && access.kind === "channel" && access.archived
    ? { status: "archived" }
    : access;
}

/**
 * Resolves whether `actingUserId` may create a new Message or Thread Reply in
 * a Conversation. Enforces `checkConversationChangeAccess` and, for DMs, additionally
 * requires the other DM participant to hold an active Membership so posting
 * into a DM with a deactivated participant is rejected consistently across
 * every posting route while read and Read-position access stay available.
 */
export function checkConversationPostAccess(
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationPostAccess {
  const access = checkConversationChangeAccess(sql, conversationId, actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  if (access.kind === "dm" && !isActiveMember(sql, access.counterpartUserId)) {
    return { status: "dm_participant_not_active" };
  }
  return access;
}
