/**
 * Conversation summaries for the authenticated sidebar.
 *
 * Joined Channels (including `#general` and private Channels the Member
 * belongs to) come first in `#general`-first then slug order, followed by the
 * Member's existing DMs newest-activity-first. `lastActivityAt` comes from the
 * newest root Message in each Conversation. DMs exist only once a first
 * Message has been sent; their summaries carry the counterpart's email-free
 * display data (`dm.counterpart`). Tickets 15/17 fill unread and unread-mention
 * counts; every field in `ConversationSummary` is present with a neutral value
 * until then.
 */
import { deriveAvatar } from "../../shared/avatar";
import type {
  ChannelSummary,
  ConversationSummary,
  MemberDirectoryEntry,
} from "../../shared/api";
import {
  directMessageCounterpartId,
  type DirectMessagePair,
} from "../../shared/dm";
import { isActiveMember } from "./auth";
import { listJoinedChannels } from "./channels";
import { latestRootMessageCreatedAt } from "./messages";

export interface ListConversationsInput {
  actingUserId: string;
}

export type ListConversationsResult =
  | { status: "ok"; conversations: ConversationSummary[] }
  | { status: "forbidden" };

type DmRow = {
  conversation_id: string;
  user_low_id: string;
  user_high_id: string;
};

type CounterpartRow = {
  id: string;
  handle: string;
  display_name: string;
};

function dmPairFromRow(row: DmRow): DirectMessagePair {
  return { userLowId: row.user_low_id, userHighId: row.user_high_id };
}

/** Reads a counterpart's email-free picker-shaped display data, or null. */
function readCounterpartEntry(sql: SqlStorage, counterpartId: string): MemberDirectoryEntry | null {
  const row = sql
    .exec<CounterpartRow>(
      "SELECT id, handle, display_name FROM users WHERE id = ?",
      counterpartId,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    avatar: deriveAvatar(row.handle, row.display_name),
  };
}

/**
 * Builds the sidebar summary for one DM Conversation from `actingUserId`'s
 * perspective. Returns null when the Conversation is not a DM, the acting
 * Member is not one of its fixed participants, or its counterpart is missing.
 * A deactivated counterpart remains listed: the active participant keeps the
 * DM and its history.
 */
export function buildDirectMessageSummary(
  sql: SqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationSummary | null {
  const row = sql
    .exec<DmRow>(
      `SELECT conversation_id, user_low_id, user_high_id
         FROM dm_conversations
        WHERE conversation_id = ?`,
      conversationId,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  const counterpartId = directMessageCounterpartId(dmPairFromRow(row), actingUserId);
  if (counterpartId === null) {
    return null;
  }
  const counterpart = readCounterpartEntry(sql, counterpartId);
  if (counterpart === null) {
    return null;
  }
  return {
    id: row.conversation_id,
    kind: "dm",
    channel: null,
    dm: { counterpart },
    lastActivityAt: latestRootMessageCreatedAt(sql, row.conversation_id),
    unreadCount: 0,
    unreadMentionCount: 0,
  };
}

function listDmConversationIdsForUser(sql: SqlStorage, userId: string): string[] {
  return sql
    .exec<{ conversation_id: string }>(
      `SELECT conversation_id
         FROM dm_conversations
        WHERE user_low_id = ? OR user_high_id = ?
        ORDER BY created_at ASC, conversation_id ASC`,
      userId,
      userId,
    )
    .toArray()
    .map((row) => row.conversation_id);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function channelConversationSummary(sql: SqlStorage, channel: ChannelSummary): ConversationSummary {
  return {
    id: channel.id,
    kind: "channel",
    channel,
    dm: null,
    // Newest root Message timestamp; null while the Channel has no Messages.
    lastActivityAt: latestRootMessageCreatedAt(sql, channel.id),
    // Filled by ticket 15; always 0 until read positions exist.
    unreadCount: 0,
    // Filled by ticket 17; always 0 until structured Mentions exist.
    unreadMentionCount: 0,
  };
}

/**
 * Builds the sidebar summary for one Conversation from `userId`'s perspective,
 * or null when the User has no current access (not an active Member, not a
 * Channel member, not a DM participant, or an unknown Conversation). Used by
 * realtime `conversation.updated` fanout so each affected Member receives their
 * own summary, including their own DM counterpart.
 */
export function buildConversationSummaryForUser(
  sql: SqlStorage,
  conversationId: string,
  userId: string,
): ConversationSummary | null {
  if (!isActiveMember(sql, userId)) {
    return null;
  }
  const kindRow = sql
    .exec<{ kind: string }>("SELECT kind FROM conversations WHERE id = ?", conversationId)
    .toArray()[0];
  if (kindRow === undefined) {
    return null;
  }
  if (kindRow.kind === "dm") {
    return buildDirectMessageSummary(sql, conversationId, userId);
  }
  if (kindRow.kind !== "channel") {
    return null;
  }
  const channelRow = sql
    .exec<{ id: string; slug: string; visibility: string; is_general: number }>(
      `SELECT c.conversation_id AS id, c.slug, c.visibility, c.is_general
         FROM channel_members cm
         JOIN channels c ON c.conversation_id = cm.conversation_id
        WHERE cm.user_id = ? AND c.conversation_id = ?`,
      userId,
      conversationId,
    )
    .toArray()[0];
  if (channelRow === undefined) {
    return null;
  }
  return channelConversationSummary(sql, {
    id: channelRow.id,
    slug: channelRow.slug,
    visibility: channelRow.visibility === "private" ? "private" : "public",
    isGeneral: Number(channelRow.is_general) === 1,
    joined: true,
  });
}

/**
 * Existing DMs for the acting Member, newest activity first. Millisecond
 * timestamps can tie, so equal-activity DMs fall back to counterpart Handle
 * and then Conversation ID for deterministic order.
 */
function listDirectMessageSummaries(sql: SqlStorage, actingUserId: string): ConversationSummary[] {
  return listDmConversationIdsForUser(sql, actingUserId)
    .map((conversationId) => buildDirectMessageSummary(sql, conversationId, actingUserId))
    .filter((summary): summary is ConversationSummary => summary !== null)
    .sort((left, right) => {
      const leftActivity = left.lastActivityAt ?? "";
      const rightActivity = right.lastActivityAt ?? "";
      if (leftActivity !== rightActivity) {
        return leftActivity < rightActivity ? 1 : -1;
      }
      return (
        compareText(left.dm?.counterpart.handle ?? "", right.dm?.counterpart.handle ?? "") ||
        compareText(left.id, right.id)
      );
    });
}

/**
 * Returns the acting Member's sidebar summaries: joined Channels in display
 * order (`#general` first, then slugs A-Z) followed by existing DMs
 * newest-activity-first. Channels the Member is not in are absent, private
 * Channels appear only for their members, and DMs appear only for their two
 * fixed participants once a first Message exists.
 */
export function listConversations(
  sql: SqlStorage,
  input: ListConversationsInput,
): ListConversationsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const channels: ConversationSummary[] = listJoinedChannels(sql, input.actingUserId).map((channel) =>
    channelConversationSummary(sql, channel),
  );
  return {
    status: "ok",
    conversations: [...channels, ...listDirectMessageSummaries(sql, input.actingUserId)],
  };
}
