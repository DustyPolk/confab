/**
 * Conversation summaries for the authenticated sidebar.
 *
 * Joined Channels (including `#general` and private Channels the Member
 * belongs to) come first in `#general`-first then slug order, followed by the
 * Member's existing DMs newest-activity-first. `lastActivityAt` comes from the
 * newest root Message in each Conversation. DMs exist only once a first
 * Message has been sent; their summaries carry the email-free display data
 * of the other people in it (`dm`). `unreadCount` is derived from the acting
 * Member's Conversation read position, Message authorship, and Tombstone state
 * (recomputed on every read, never stored as a counter); `unreadMentionCount`
 * derives the Member's unread direct Mentions from the same Conversation read
 * position for root Mentions and from Thread participant read positions for
 * Reply Mentions (Tombstones excluded; Replies never inflate `unreadCount`).
 */
import {
  defaultNotificationPreference,
  isNotificationPreferenceLevel,
  type ChannelSummary,
  type ConversationKind,
  type ConversationSummary,
  type DirectMessageSummary,
  type NotificationPreferenceLevel,
} from "../../shared/api";
import { directMessagePeople } from "../../shared/dm";
import { isActiveMember } from "./auth";
import {
  channelSummaryColumns,
  toChannelSummary,
  type ChannelSummaryColumns,
} from "./channel-summary";
import { listJoinedChannels } from "./channels";
import { checkConversationAccess } from "./conversation-access";
import { readDirectMessageSummaries } from "./dm-summary";
import { latestRootMessageCreatedAt } from "./messages";
import {
  countUnreadConversationThreadReplies,
  listUnreadThreads,
  readConversationReadState,
} from "./read-state";
import type { DomainSqlStorage } from "./sql-storage";

export interface ListConversationsInput {
  actingUserId: string;
}

export type ListConversationsResult =
  | { status: "ok"; conversations: ConversationSummary[] }
  | { status: "forbidden" };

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

/** When the Member made each of their Favorites one, by Conversation. */
function readFavorites(sql: DomainSqlStorage, userId: string): Map<string, string> {
  return new Map(
    sql
      .exec<{ conversation_id: string; added_at: string }>(
        "SELECT conversation_id, added_at FROM favorite_conversations WHERE user_id = ?",
        userId,
      )
      .toArray()
      .map((row) => [row.conversation_id, row.added_at]),
  );
}

function readFavoritedAt(
  sql: DomainSqlStorage,
  userId: string,
  conversationId: string,
): string | null {
  return (
    sql
      .exec<{ added_at: string }>(
        "SELECT added_at FROM favorite_conversations WHERE user_id = ? AND conversation_id = ?",
        userId,
        conversationId,
      )
      .toArray()[0]?.added_at ?? null
  );
}

/** What the Member set for each of their Conversations, read at once for a whole list. */
interface MemberSettings {
  readonly preferences: ReadonlyMap<string, NotificationPreferenceLevel>;
  readonly favorites: ReadonlyMap<string, string>;
}

/**
 * Builds the sidebar summary for one DM Conversation from `actingUserId`'s
 * perspective. Returns null when the Conversation is not a DM or the acting
 * Member is not one of its fixed participants. Deactivated participants remain
 * listed: the others keep the DM and its history.
 */
export function buildDirectMessageSummary(
  sql: DomainSqlStorage,
  conversationId: string,
  actingUserId: string,
): ConversationSummary | null {
  const dm = readDirectMessageSummaries(sql, [conversationId], actingUserId).get(conversationId);
  return dm === undefined ? null : directMessageConversationSummary(sql, conversationId, dm, actingUserId);
}

function directMessageConversationSummary(
  sql: DomainSqlStorage,
  conversationId: string,
  dm: DirectMessageSummary,
  actingUserId: string,
  settings?: MemberSettings,
): ConversationSummary {
  const readState = readConversationReadState(sql, conversationId, actingUserId);
  return {
    id: conversationId,
    kind: "dm",
    channel: null,
    dm,
    lastActivityAt: latestRootMessageCreatedAt(sql, conversationId),
    unreadCount: readState.unreadCount,
    unreadMentionCount: readState.unreadMentionCount,
    unreadThreadReplyCount: countUnreadConversationThreadReplies(sql, conversationId, actingUserId),
    unreadThreads: listUnreadThreads(sql, conversationId, actingUserId),
    notificationPreference: readNotificationPreference(
      sql,
      actingUserId,
      conversationId,
      "dm",
      settings?.preferences,
    ),
    favoritedAt:
      settings === undefined
        ? readFavoritedAt(sql, actingUserId, conversationId)
        : (settings.favorites.get(conversationId) ?? null),
  };
}

function listDmConversationIdsForUser(sql: DomainSqlStorage, userId: string): string[] {
  return sql
    .exec<{ conversation_id: string }>(
      "SELECT conversation_id FROM dm_participants WHERE user_id = ?",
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
  settings?: MemberSettings,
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
    unreadThreads: listUnreadThreads(sql, channel.id, actingUserId),
    notificationPreference: readNotificationPreference(
      sql,
      actingUserId,
      channel.id,
      "channel",
      settings?.preferences,
    ),
    favoritedAt:
      settings === undefined
        ? readFavoritedAt(sql, actingUserId, channel.id)
        : (settings.favorites.get(channel.id) ?? null),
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
    .exec<ChannelSummaryColumns>(
      `SELECT ${channelSummaryColumns("c")}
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
  return channelConversationSummary(sql, toChannelSummary(conversationId, channelRow, true), userId);
}

function firstHandle(dm: DirectMessageSummary | null): string {
  return (dm === null ? undefined : directMessagePeople(dm)[0]?.handle) ?? "";
}

/**
 * Existing DMs for the acting Member, newest activity first. Millisecond
 * timestamps can tie, so equal-activity DMs fall back to the first other person's Handle
 * and then Conversation ID for deterministic order.
 */
function listDirectMessageSummaries(
  sql: DomainSqlStorage,
  actingUserId: string,
  settings: MemberSettings,
): ConversationSummary[] {
  const conversationIds = listDmConversationIdsForUser(sql, actingUserId);
  return [...readDirectMessageSummaries(sql, conversationIds, actingUserId)]
    .map(([conversationId, dm]) =>
      directMessageConversationSummary(sql, conversationId, dm, actingUserId, settings),
    )
    .sort((left, right) => {
      const leftActivity = left.lastActivityAt ?? "";
      const rightActivity = right.lastActivityAt ?? "";
      if (leftActivity !== rightActivity) {
        return leftActivity < rightActivity ? 1 : -1;
      }
      return (
        compareText(firstHandle(left.dm), firstHandle(right.dm)) ||
        compareText(left.id, right.id)
      );
    });
}

/**
 * Returns the acting Member's sidebar summaries: joined Channels in display
 * order (`#general` first, then slugs A-Z) followed by existing DMs
 * newest-activity-first. Channels the Member is not in are absent, private
 * Channels appear only for their members, and DMs appear only for their
 * fixed participants once a first Message exists.
 */
export function listConversations(
  sql: DomainSqlStorage,
  input: ListConversationsInput,
): ListConversationsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const settings: MemberSettings = {
    preferences: readNotificationPreferencesForUser(sql, input.actingUserId),
    favorites: readFavorites(sql, input.actingUserId),
  };
  const channels: ConversationSummary[] = listJoinedChannels(sql, input.actingUserId).map(
    (channel) => channelConversationSummary(sql, channel, input.actingUserId, settings),
  );
  return {
    status: "ok",
    conversations: [...channels, ...listDirectMessageSummaries(sql, input.actingUserId, settings)],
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

export interface SetConversationFavoriteInput {
  actingUserId: string;
  conversationId: string;
  favorite: boolean;
}

export type SetConversationFavoriteResult =
  | { status: "ok"; conversationId: string; favoritedAt: string | null }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/** Makes a Conversation that the Member can open one of their Favorites, or takes it off. One that is keeps its place. */
export function setConversationFavorite(
  sql: DomainSqlStorage,
  { actingUserId, conversationId, favorite }: SetConversationFavoriteInput,
  nowMs: number,
): SetConversationFavoriteResult {
  const access = checkConversationAccess(sql, conversationId, actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  if (favorite) {
    sql.exec(
      `INSERT INTO favorite_conversations (user_id, conversation_id, added_at) VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
      actingUserId,
      conversationId,
      new Date(nowMs).toISOString(),
    );
  } else {
    sql.exec(
      "DELETE FROM favorite_conversations WHERE user_id = ? AND conversation_id = ?",
      actingUserId,
      conversationId,
    );
  }
  return {
    status: "ok",
    conversationId,
    favoritedAt: readFavoritedAt(sql, actingUserId, conversationId),
  };
}
