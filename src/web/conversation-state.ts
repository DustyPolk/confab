/**
 * Pure sidebar Conversation state helpers for the realtime shell.
 *
 * `conversation.updated` carries each affected Member's own Conversation
 * summary, so the shell can add, replace, reorder, or remove sidebar entries
 * without another HTTP round trip. `message.created` updates a known
 * Conversation's `lastActivityAt` in place (and reorders DMs newest-first).
 * Unknown Conversations or an unloaded sidebar let the caller fall back to
 * `GET /api/conversations`.
 */
import type {
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
  ThreadReadState,
} from "../shared/api";
import { directMessagePeople } from "../shared/dm";
import { UNREAD_THREADS_CAP } from "../shared/read-state";
import type { MarkedUnread } from "./conversation-sync";
import type {
  ConversationUpdatedEvent,
  ConversationUpdatedPayload,
  MessageCreatedEvent,
  MessageCreatedPayload,
  FavoriteUpdatedEvent,
  FavoriteUpdatedPayload,
  NotificationPreferenceUpdatedEvent,
  NotificationPreferenceUpdatedPayload,
  ReadStateUpdatedEvent,
} from "../shared/realtime";

function firstHandle({ dm }: ConversationSummary): string {
  return (dm === null ? undefined : directMessagePeople(dm)[0]?.handle) ?? "";
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isLaterIso(candidate: string, baseline: string | null): boolean {
  if (baseline === null) {
    return true;
  }
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
    return candidateMs > baselineMs;
  }
  return candidate > baseline;
}

/**
 * Orders sidebar summaries the way `GET /api/conversations` does: joined
 * Channels first (`#general` first, then slugs A-Z), followed by DMs
 * newest-activity-first with ties broken by counterpart Handle then
 * Conversation ID.
 */
export function sortConversationSummaries(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort((left, right) => {
    const leftIsChannel = left.kind === "channel";
    const rightIsChannel = right.kind === "channel";
    if (leftIsChannel !== rightIsChannel) {
      return leftIsChannel ? -1 : 1;
    }
    if (leftIsChannel) {
      const leftGeneral = left.channel?.isGeneral === true ? 1 : 0;
      const rightGeneral = right.channel?.isGeneral === true ? 1 : 0;
      if (leftGeneral !== rightGeneral) {
        return rightGeneral - leftGeneral;
      }
      return (
        compareText(left.channel?.slug ?? "", right.channel?.slug ?? "") ||
        compareText(left.id, right.id)
      );
    }
    const leftActivity = left.lastActivityAt ?? "";
    const rightActivity = right.lastActivityAt ?? "";
    if (leftActivity !== rightActivity) {
      return leftActivity < rightActivity ? 1 : -1;
    }
    return (
      compareText(firstHandle(left), firstHandle(right)) ||
      compareText(left.id, right.id)
    );
  });
}

/**
 * Applies one `conversation.updated` payload: adds or replaces the Member's
 * summary and re-sorts, or drops the Conversation on a removal event.
 */
export function applyConversationUpdated(
  conversations: readonly ConversationSummary[],
  payload: ConversationUpdatedPayload,
): ConversationSummary[] {
  if (payload.removed || payload.conversation === null) {
    return conversations.filter((conversation) => conversation.id !== payload.conversationId);
  }
  const summary = payload.conversation;
  const exists = conversations.some((conversation) => conversation.id === summary.id);
  const next = exists
    ? conversations.map((conversation) => (conversation.id === summary.id ? summary : conversation))
    : [...conversations, summary];
  return sortConversationSummaries(next);
}

export interface MessageActivityUpdate {
  conversations: ConversationSummary[];
  /** False when the Conversation is not in the current sidebar state. */
  matched: boolean;
}

/**
 * Applies `message.created` sidebar activity for a root Message: advances the
 * Conversation's `lastActivityAt` (never backwards) and re-sorts so active DMs
 * move to the top. Replies do not change sidebar last activity.
 */
export function applyMessageActivity(
  conversations: readonly ConversationSummary[],
  payload: MessageCreatedPayload,
): MessageActivityUpdate {
  const existing = conversations.find(
    (conversation) => conversation.id === payload.conversationId,
  );
  if (existing === undefined) {
    return { conversations: [...conversations], matched: false };
  }
  if (payload.rootMessageId !== null) {
    return { conversations: [...conversations], matched: true };
  }
  const createdAt = payload.message.createdAt;
  if (!isLaterIso(createdAt, existing.lastActivityAt)) {
    return { conversations: [...conversations], matched: true };
  }
  const updated = conversations.map((conversation) =>
    conversation.id === payload.conversationId
      ? { ...conversation, lastActivityAt: createdAt }
      : conversation,
  );
  return { conversations: sortConversationSummaries(updated), matched: true };
}

export interface ConversationReadStateUpdate {
  conversations: ConversationSummary[];
  /** False when the Conversation is not in the current sidebar state. */
  matched: boolean;
}

/**
 * Applies one Member-specific Conversation read state (from a read response or
 * `read-state.updated` event) to the sidebar: only the matching Conversation's
 * `unreadCount` and `unreadMentionCount` change; ordering and last activity are
 * untouched. Unmatched Conversations are reported so the caller can refresh.
 */
export function applyConversationReadStateToSummaries(
  conversations: readonly ConversationSummary[],
  state: ConversationReadState,
): ConversationReadStateUpdate {
  let matched = false;
  const next = conversations.map((conversation) => {
    if (conversation.id !== state.conversationId) {
      return conversation;
    }
    matched = true;
    if (
      conversation.unreadCount === state.unreadCount &&
      conversation.unreadMentionCount === state.unreadMentionCount
    ) {
      return conversation;
    }
    return {
      ...conversation,
      unreadCount: state.unreadCount,
      unreadMentionCount: state.unreadMentionCount,
    };
  });
  return { conversations: matched ? next : [...conversations], matched };
}

/**
 * Applies the read state of one Thread to the `unreadThreads` of its
 * Conversation. `matched` is false when only the server can tell the new set:
 * a full one may have left Threads out, so one less there calls for a refresh.
 */
export function applyThreadReadStateToSummaries(
  conversations: readonly ConversationSummary[],
  state: ThreadReadState,
): ConversationReadStateUpdate {
  const unread = state.participant && state.unreadReplyCount > 0;
  let matched = true;
  const next = conversations.map((conversation) => {
    const { unreadThreads } = conversation;
    if (
      conversation.id !== state.conversationId ||
      unreadThreads.includes(state.rootMessageId) === unread
    ) {
      return conversation;
    }
    const full = unreadThreads.length >= UNREAD_THREADS_CAP;
    if (unread) {
      return full
        ? conversation
        : { ...conversation, unreadThreads: [...unreadThreads, state.rootMessageId] };
    }
    matched = !full;
    return {
      ...conversation,
      unreadThreads: unreadThreads.filter((id) => id !== state.rootMessageId),
    };
  });
  return { conversations: next, matched };
}

/** Shows what the Member just marked unread, before the server has counted it. */
export function applyMarkedUnreadToSummaries(
  conversations: readonly ConversationSummary[],
  { conversationId, rootMessageId, unreadCount, unreadMentionCount }: MarkedUnread,
): ConversationSummary[] {
  return conversations.map((conversation) => {
    if (conversation.id !== conversationId) {
      return conversation;
    }
    const mentions = conversation.unreadMentionCount + unreadMentionCount;
    return rootMessageId === null
      ? { ...conversation, unreadCount, unreadMentionCount: mentions }
      : {
          ...conversation,
          unreadMentionCount: mentions,
          unreadThreads: [...new Set([...conversation.unreadThreads, rootMessageId])],
        };
  });
}

/** The Threads with unread Replies, for the badge: not those in muted Conversations or archived Channels. */
export function countUnreadThreads(conversations: readonly ConversationSummary[] | null): number {
  return (conversations ?? []).reduce(
    (total, { notificationPreference, channel, unreadThreads }) =>
      notificationPreference === "muted" || (channel?.archivedAt ?? null) !== null
        ? total
        : total + unreadThreads.length,
    0,
  );
}

export interface ConversationSettingUpdate {
  conversations: ConversationSummary[];
  /** False when the Conversation is not in the current sidebar state. */
  matched: boolean;
}

/**
 * Applies one Member-specific Notification preference update to the sidebar:
 * only the matching Conversation's `notificationPreference` changes; ordering
 * and activity stay untouched. Unmatched Conversations are reported so the
 * caller can schedule a fallback refresh.
 */
export function applyNotificationPreferenceToSummaries(
  conversations: readonly ConversationSummary[],
  { conversationId, level }: NotificationPreferenceUpdatedPayload,
): ConversationSettingUpdate {
  return applyConversationSetting(conversations, conversationId, { notificationPreference: level });
}

/** The same for a Conversation that became a Favorite or stopped being one. */
export function applyFavoriteToSummaries(
  conversations: readonly ConversationSummary[],
  { conversationId, favoritedAt }: FavoriteUpdatedPayload,
): ConversationSettingUpdate {
  return applyConversationSetting(conversations, conversationId, { favoritedAt });
}

function applyConversationSetting(
  conversations: readonly ConversationSummary[],
  conversationId: string,
  setting: Partial<Pick<ConversationSummary, "notificationPreference" | "favoritedAt">>,
): ConversationSettingUpdate {
  return {
    conversations: conversations.map((conversation) =>
      conversation.id === conversationId ? { ...conversation, ...setting } : conversation,
    ),
    matched: conversations.some(({ id }) => id === conversationId),
  };
}

export interface TrackedThreadUnread {
  readonly unreadReplyCount: number;
  readonly unreadMentionCount: number;
}

/**
 * Computes the alert-eligible unread count for one Conversation respecting its
 * Notification preference:
 * - an archived Channel: always `0`, because it is not in the sidebar.
 * - `"muted"`: always `0` (suppresses tab-title counts, alerts, and chimes).
 * - `"mentions"`: direct unread Mentions (`unreadMentionCount`) plus
 *   non-mention unread Replies in participated Threads (preserving server-
 *   derived `unreadThreadReplyCount` across reloads without double-counting
 *   live tracked Threads).
 * - `"all"`: all unread root Messages/Mentions (without double-counting root
 *   Mentions) plus unread Replies in participated Threads and any live
 *   non-participated Replies observed in this session.
 */
export function computeConversationAlertUnreadCount(
  conversation: ConversationSummary,
  trackedThreads?: ReadonlyMap<string, TrackedThreadUnread>,
  liveAllThreadReplyCount = 0,
): number {
  const preference: NotificationPreferenceLevel = conversation.notificationPreference;
  if (preference === "muted" || (conversation.channel?.archivedAt ?? null) !== null) {
    return 0;
  }

  let trackedReplyMentions = 0;
  let trackedNonMentionReplies = 0;
  if (trackedThreads !== undefined) {
    for (const thread of trackedThreads.values()) {
      const replies = Math.max(0, thread.unreadReplyCount);
      const mentions = Math.max(0, thread.unreadMentionCount);
      trackedReplyMentions += mentions;
      trackedNonMentionReplies += Math.max(0, replies - mentions);
    }
  }

  const persistedNonMentionReplies = Math.max(0, conversation.unreadThreadReplyCount);
  const effectiveNonMentionReplies = Math.max(
    persistedNonMentionReplies,
    trackedNonMentionReplies,
  );

  if (preference === "mentions") {
    return Math.max(0, conversation.unreadMentionCount) + effectiveNonMentionReplies;
  }

  const rootMentions = Math.max(0, conversation.unreadMentionCount - trackedReplyMentions);
  const rootUnreads = Math.max(Math.max(0, conversation.unreadCount), rootMentions);
  const participatedReplies = effectiveNonMentionReplies + trackedReplyMentions;
  return rootUnreads + participatedReplies + Math.max(0, liveAllThreadReplyCount);
}

/**
 * Computes the total alert-eligible unread count across all sidebar
 * Conversations (used for the browser tab title and favicon indicator).
 */
export function computeAlertUnreadCount(
  conversations: readonly ConversationSummary[] | null,
  threadUnreadByConversation?: ReadonlyMap<string, ReadonlyMap<string, TrackedThreadUnread>>,
  liveAllThreadReplyCountsByConversation?: ReadonlyMap<string, number>,
): number {
  if (conversations === null) {
    return 0;
  }
  let total = 0;
  for (const conversation of conversations) {
    total += computeConversationAlertUnreadCount(
      conversation,
      threadUnreadByConversation?.get(conversation.id),
      liveAllThreadReplyCountsByConversation?.get(conversation.id) ?? 0,
    );
  }
  return total;
}

/** Sidebar-affecting realtime events that can be queued across a Conversations fetch. */
export type SidebarRealtimeEvent =
  | ConversationUpdatedEvent
  | MessageCreatedEvent
  | ReadStateUpdatedEvent
  | NotificationPreferenceUpdatedEvent
  | FavoriteUpdatedEvent;

export interface SidebarEventReplayResult {
  conversations: ConversationSummary[];
  /** True when at least one queued event targeted a Conversation absent from the sidebar. */
  hasUnmatched: boolean;
}

function applySidebarEventWithMatch(
  conversations: readonly ConversationSummary[],
  event: SidebarRealtimeEvent,
): { conversations: ConversationSummary[]; matched: boolean } {
  if (event.type === "conversation.updated") {
    return {
      conversations: applyConversationUpdated(conversations, event.payload),
      matched: true,
    };
  }
  if (event.type === "read-state.updated") {
    const { conversationReadState, threadReadState } = event.payload;
    const threads =
      threadReadState === null
        ? { conversations: [...conversations], matched: true }
        : applyThreadReadStateToSummaries(conversations, threadReadState);
    if (conversationReadState === null) {
      return threads;
    }
    const update = applyConversationReadStateToSummaries(
      threads.conversations,
      conversationReadState,
    );
    return { ...update, matched: update.matched && threads.matched };
  }
  if (event.type === "notification-preference.updated") {
    return applyNotificationPreferenceToSummaries(conversations, event.payload);
  }
  if (event.type === "favorite.updated") {
    return applyFavoriteToSummaries(conversations, event.payload);
  }
  if (event.payload.rootMessageId !== null) {
    return { conversations: [...conversations], matched: true };
  }
  return applyMessageActivity(conversations, event.payload);
}

/** Applies one sidebar-affecting realtime event to the current summaries. */
export function applySidebarEvent(
  conversations: readonly ConversationSummary[],
  event: SidebarRealtimeEvent,
): ConversationSummary[] {
  return applySidebarEventWithMatch(conversations, event).conversations;
}

/**
 * Replays events that arrived while a `GET /api/conversations` fetch was in
 * flight on top of the fetched list and reports whether any queued event
 * targeted a Conversation absent from the fetched summaries.
 */
export function replaySidebarEventsWithMatch(
  conversations: readonly ConversationSummary[],
  events: readonly SidebarRealtimeEvent[],
): SidebarEventReplayResult {
  let current = [...conversations];
  let hasUnmatched = false;
  for (const event of events) {
    const update = applySidebarEventWithMatch(current, event);
    current = update.conversations;
    if (!update.matched) {
      hasUnmatched = true;
    }
  }
  return { conversations: current, hasUnmatched };
}

/**
 * Replays events that arrived while a `GET /api/conversations` fetch was in
 * flight on top of the fetched list. Events are absolute per-User summaries or
 * last-activity updates, so replaying an event already reflected in the server
 * response is idempotent; replaying those that committed after the snapshot
 * keeps the sidebar current without discarding the fetched state.
 */
export function replaySidebarEvents(
  conversations: readonly ConversationSummary[],
  events: readonly SidebarRealtimeEvent[],
): ConversationSummary[] {
  return replaySidebarEventsWithMatch(conversations, events).conversations;
}
