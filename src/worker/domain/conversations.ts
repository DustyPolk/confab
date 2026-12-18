/**
 * Conversation summaries for the authenticated sidebar.
 *
 * Joined Channels (including `#general` and private Channels the Member
 * belongs to) come first in `#general`-first then slug order, followed by the
 * Member's existing DMs newest-activity-first. `lastActivityAt` comes from the
 * newest root Message in each Conversation. DMs exist only once a first
 * Message has been sent; their summaries carry the counterpart's email-free
 * display data (`dm.counterpart`). `unreadCount` is derived from the acting
 * Member's Conversation read position, Message authorship, and Tombstone state
 * (recomputed on every read, never stored as a counter); `unreadMentionCount`
 * derives the Member's unread direct Mentions from the same Conversation read
 * position for root Mentions and from Thread participant read positions for
 * Reply Mentions (Tombstones excluded; Replies never inflate `unreadCount`).
 */
import { deriveAvatar } from "../../shared/avatar";
import {
  defaultNotificationPreference,
  isNotificationPreferenceLevel,
  type ChannelSummary,
  type ConversationKind,
  type ConversationSummary,
  type MemberDirectoryEntry,
  type NotificationPreferenceLevel,
} from "../../shared/api";
import {
  directMessageCounterpartId,
  type DirectMessagePair,
} from "../../shared/dm";
import { isActiveMember } from "./auth";
import { listJoinedChannels } from "./channels";
import { checkConversationAccess } from "./conversation-access";
import { latestRootMessageCreatedAt } from "./messages";
import {
  countUnreadConversationThreadReplies,
  readConversationReadState,
} from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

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
  avatar_id: string | null;
};

type NotificationPreferenceRow = {
  conversation_id: string;
  level: string;
};

function readNotificationPreferencesForUser(
  sql: DomainSqlStorage,
  userId: string,
): Map<string, NotificationPreferenceLevel> {
  const preferences = new Map<string, NotificationPreferenceLevel>();
  for (const row of sql
    .exec<NotificationPreferenceRow>(
      `SELECT conversation_id, level
         FROM conversation_notification_preferences
        WHERE user_id = ?`,
      userId,
    )
    .toArray()) {
    if (isNotificationPreferenceLevel(row.level)) {
      preferences.set(row.conversation_id, row.level);
    }
  }
  return preferences;
}

function readNotificationPreference(
  sql: DomainSqlStorage,
  userId: string,
  conversationId: string,
  kind: ConversationKind,
  preferences?: ReadonlyMap<string, NotificationPreferenceLevel>,
): NotificationPreferenceLevel {
  if (preferences !== undefined) {
    return preferences.get(conversationId) ?? defaultNotificationPreference(kind);
  }
  const row = sql
    .exec<{ level: string }>(
      `SELECT level
         FROM conversation_notification_preferences
        WHERE user_id = ? AND conversation_id = ?`,
      userId,
      conversationId,
    )
    .toArray()[0];
  if (row !== undefined && isNotificationPreferenceLevel(row.level)) {
    return row.level;
  }
  return defaultNotificationPreference(kind);
}

function dmPairFromRow(row: DmRow): DirectMessagePair {
  return { userLowId: row.user_low_id, userHighId: row.user_high_id };
}

/** Reads a counterpart's email-free picker-shaped display data, or null. */
function readCounterpartEntry(sql: DomainSqlStorage, counterpartId: string): MemberDirectoryEntry | null {
  const row = sql
    .exec<CounterpartRow>(
      "SELECT id, handle, display_name, avatar_id FROM users WHERE id = ?",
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
    avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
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
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
  preferences?: ReadonlyMap<string, NotificationPreferenceLevel>,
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
  const readState = readConversationReadState(sql, row.conversation_id, actingUserId);
  return {
    id: row.conversation_id,
    kind: "dm",
    channel: null,
    dm: { counterpart },
    lastActivityAt: latestRootMessageCreatedAt(sql, row.conversation_id),
    unreadCount: readState.unreadCount,
    unreadMentionCount: readState.unreadMentionCount,
    unreadThreadReplyCount: countUnreadConversationThreadReplies(
      sql,
      row.conversation_id,
      actingUserId,
    ),
    notificationPreference: readNotificationPreference(
      sql,
      actingUserId,
      row.conversation_id,
      "dm",
      preferences,
    ),
  };
}

function listDmConversationIdsForUser(sql: DomainSqlStorage, userId: string): string[] {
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

function channelConversationSummary(
  sql: DomainSqlStorage,
  channel: ChannelSummary,
  actingUserId: string,
  preferences?: ReadonlyMap<string, NotificationPreferenceLevel>,
): ConversationSummary {
  const readState = readConversationReadState(sql, channel.id, actingUserId);
  return {
    id: channel.id,
    kind: "channel",
    channel,
    dm: null,
    // Newest root Message timestamp; null while the Channel has no Messages.
    lastActivityAt: latestRootMessageCreatedAt(sql, channel.id),
    unreadCount: readState.unreadCount,
    unreadMentionCount: readState.unreadMentionCount,
    unreadThreadReplyCount: countUnreadConversationThreadReplies(sql, channel.id, actingUserId),
    notificationPreference: readNotificationPreference(
      sql,
      actingUserId,
      channel.id,
      "channel",
      preferences,
    ),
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
  sql: DomainSqlStorage,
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
    .exec<{ id: string; slug: string; visibility: string; is_general: number; topic: string | null }>(
      `SELECT c.conversation_id AS id, c.slug, c.visibility, c.is_general, c.topic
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
  return channelConversationSummary(
    sql,
    {
      id: channelRow.id,
      slug: channelRow.slug,
      visibility: channelRow.visibility === "private" ? "private" : "public",
      isGeneral: Number(channelRow.is_general) === 1,
      joined: true,
      topic: channelRow.topic ?? null,
    },
    userId,
  );
}

/**
 * Existing DMs for the acting Member, newest activity first. Millisecond
 * timestamps can tie, so equal-activity DMs fall back to counterpart Handle
 * and then Conversation ID for deterministic order.
 */
function listDirectMessageSummaries(
  sql: DomainSqlStorage,
  actingUserId: string,
  preferences: ReadonlyMap<string, NotificationPreferenceLevel>,
): ConversationSummary[] {
  return listDmConversationIdsForUser(sql, actingUserId)
    .map((conversationId) =>
      buildDirectMessageSummary(sql, conversationId, actingUserId, preferences),
    )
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
  sql: DomainSqlStorage,
  input: ListConversationsInput,
): ListConversationsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const preferences = readNotificationPreferencesForUser(sql, input.actingUserId);
  const channels: ConversationSummary[] = listJoinedChannels(sql, input.actingUserId).map(
    (channel) => channelConversationSummary(sql, channel, input.actingUserId, preferences),
  );
  return {
    status: "ok",
    conversations: [...channels, ...listDirectMessageSummaries(sql, input.actingUserId, preferences)],
  };
}

export interface SetConversationNotificationPreferenceInput {
  actingUserId: string;
  conversationId: string;
  level: NotificationPreferenceLevel;
}

export type SetConversationNotificationPreferenceResult =
  | { status: "ok"; conversationId: string; level: NotificationPreferenceLevel }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Upserts the acting Member's Notification preference for one accessible
 * Conversation inside the DO transaction, enforcing ADR-0003 Conversation
 * access with no Admin override.
 */
export function setConversationNotificationPreference(
  sql: DomainSqlStorage,
  input: SetConversationNotificationPreferenceInput,
  nowMs: number = Date.now(),
): SetConversationNotificationPreferenceResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO conversation_notification_preferences (user_id, conversation_id, level, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, conversation_id) DO UPDATE SET
       level = excluded.level,
       updated_at = excluded.updated_at`,
    input.actingUserId,
    input.conversationId,
    input.level,
    now,
  );
  return {
    status: "ok",
    conversationId: input.conversationId,
    level: input.level,
  };
}
