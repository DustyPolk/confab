/**
 * Shared realtime contract: the server-push WebSocket event envelope, the
 * close codes used for session and Membership revocation, and the pure
 * helpers the web client uses to derive WebSocket URLs and reconnect delays.
 *
 * Events are JSON envelopes of `{ type, payload }`. Unknown event types are
 * ignored by older clients, and every event is self-contained so no replay log
 * is needed. Reconnecting clients re-fetch authoritative state over HTTP.
 */
import {
  isNotificationPreferenceLevel,
  type AdminResetNotice,
  type AlertSettings,
  type ConversationReadState,
  type ConversationSummary,
  type CustomEmoji,
  type CustomStatus,
  type LinkPreview,
  type Poll,
  type MemberDirectoryEntry,
  type Message,
  type MessageMention,
  type ConversationFavoriteResponse,
  type NotificationPreferenceLevel,
  type Reminder,
  type ScheduledMessageCounts,
  type ThreadReadState,
  type ThreadSummary,
} from "./api";
import type { PushPayload } from "./push";
import { hasExactKeys, isAvatar } from "./avatar";
import { isCustomEmoji } from "./custom-emoji";
import { isCustomStatus } from "./custom-status";
import { isAlertSettings } from "./quiet-hours";
import { isReservedMentionHandle } from "./mentions";
import {
  isProjectUpdatedPayload,
  isTaskUpdatedPayload,
  type ProjectUpdatedPayload,
  type TaskUpdatedPayload,
} from "./projects";
import { isNoteUpdatedPayload, type NoteUpdatedPayload } from "./notes";
import { isWhiteboardUpdatedPayload, type WhiteboardUpdatedPayload } from "./whiteboards";
import { isReactionSummaryList } from "./reactions";
import { isThreadSummary } from "./threads";

/** Same-origin WebSocket endpoint served by the Worker and proxied in dev/production. */
export const REALTIME_PATH = "/ws";
/** Query parameter with which a tab's first WebSocket hands back the opening answer's mark. */
export const OPENED_QUERY_PARAM = "opened";

/**
 * `/ws?presence=changes`: this client understands `presence.changed`. A client that doesn't ask, such
 * as a tab still running an older build, gets one `presence.updated` for each Member instead.
 */
export const PRESENCE_QUERY_PARAM = "presence";
export const PRESENCE_CHANGES = "changes";

/** Application close codes (4000-4999 range) used when the server revokes access. */
export const REALTIME_CLOSE_CODES = {
  /** The authenticated session was revoked (logout, password change/reset, rotation). */
  sessionRevoked: 4001,
  /** The Member's Membership was deactivated. */
  membershipDeactivated: 4002,
} as const;

export type RealtimeCloseCode = (typeof REALTIME_CLOSE_CODES)[keyof typeof REALTIME_CLOSE_CODES];

/** Human-readable close reasons accompanying the application close codes. */
export const REALTIME_CLOSE_REASONS = {
  sessionRevoked: "session_revoked",
  membershipDeactivated: "membership_deactivated",
} as const;

/** Why the server revoked a connection. Shared by the close frame and the pre-close notice. */
export type RealtimeRevocationReason =
  | (typeof REALTIME_CLOSE_REASONS)["sessionRevoked"]
  | (typeof REALTIME_CLOSE_REASONS)["membershipDeactivated"];

/**
 * Best-effort notice sent to a socket immediately before the server closes it
 * for revocation. The authoritative signals remain the close frame (4001/4002)
 * and the HTTP 401 on any re-check; clients re-check auth on both. The notice
 * exists so the UI can return to sign-in without waiting for the runtime's
 * WebSocket close teardown, and carries no identity or secret material.
 */
export interface SessionRevokedPayload {
  reason: RealtimeRevocationReason;
}

/** Minimal JSON-framed event envelope shared by every realtime event type. */
export interface RealtimeEventEnvelope<TType extends string, TPayload> {
  type: TType;
  payload: TPayload;
}

/**
 * `message.created` carries the canonical Message plus the ordering and
 * reconciliation fields at the top of the payload so clients need not reach
 * into the Message to route or deduplicate an event. `rootMessageId` is null
 * for root Messages and set for Replies. For a Reply, `rootThread` carries the
 * root's versioned Thread metadata after that Reply (so duplicate or
 * out-of-order events cannot regress a root's reply count); for a root Message
 * `rootThread` is null and the root's metadata is `message.thread`.
 */
export interface MessageCreatedPayload {
  conversationId: string;
  sequence: number;
  clientMessageId: string;
  rootMessageId: string | null;
  message: Message;
  rootThread: ThreadSummary | null;
}

/**
 * `message.updated` carries the canonical edited Message — including its
 * reconciled `mentions` and updated `body` — plus the same routing and
 * reconciliation fields as `message.created` (without the send's client
 * idempotency key at the top level; the Message itself still carries it). An
 * edit never changes the Message's sequence, author, or Thread relation. For an
 * edited Reply, `rootThread` carries the root's current Thread summary so main
 * timelines and open Thread panels stay consistent; for an edited root
 * `rootThread` is null and the root's own metadata is `message.thread`.
 */
export interface MessageUpdatedPayload {
  conversationId: string;
  sequence: number;
  rootMessageId: string | null;
  message: Message;
  rootThread: ThreadSummary | null;
}

/**
 * `message.deleted` carries the canonical content-free Tombstone plus the same
 * routing fields as `message.created`. Tombstoning keeps the Message's
 * sequence, author, and Thread relation in place and clears its body,
 * Attachments, Reactions, and Mentions. For a deleted Reply, `rootThread` is
 * the root's updated Thread summary after that Reply stopped counting (reply
 * count and last-reply metadata can change or reset); for a deleted root
 * `rootThread` is null and the Tombstone's `message.thread` still summarizes
 * its preserved Replies.
 */
export interface MessageDeletedPayload {
  conversationId: string;
  sequence: number;
  rootMessageId: string | null;
  message: Message;
  rootThread: ThreadSummary | null;
}

/**
 * `reaction.updated` carries one canonical Message whose Reaction summary was
 * just changed by an add or remove, with its Conversation and ordering/routing
 * fields mirrored at the top level (`conversationId`, `messageId`, `sequence`,
 * `rootMessageId`). The payload is viewer-specific: `message` — including the
 * `reactedByMe` flags on its `reactions` — is computed for the receiving
 * socket's Member, so fanout builds one payload per authorized User and never
 * sends another Member's perspective. Reactions never change a Message's
 * sequence, content, author, or Thread metadata, and an idempotent add/remove
 * no-op emits no event. A deleted Message clears its Reactions and emits only
 * `message.deleted`; a `reaction.updated` payload is never a Tombstone.
 */
export interface MessageRefreshedPayload {
  conversationId: string;
  messageId: string;
  sequence: number;
  rootMessageId: string | null;
  message: Message;
}

/**
 * `conversation.updated` carries the acting Member's own Conversation summary
 * so sidebars can appear/update, and an explicit removal indication when the
 * Member lost access. `conversation` is null exactly when `removed` is true.
 */
export interface ConversationUpdatedPayload {
  conversationId: string;
  conversation: ConversationSummary | null;
  removed: boolean;
}

/**
 * `read-state.updated` carries one Member's derived read state. It is
 * delivered **only** to the affected User's own connections (every tab), never
 * to other Members, and is used for multi-tab sync and live unread indicators.
 * `conversationReadState` is present when the Member's Conversation read
 * position advanced or their derived Conversation unread/mention counts
 * changed (for example a new root Message, a root Tombstone, or an explicit
 * Conversation read). `threadReadState` is present when the Member's Thread
 * read position advanced (Thread read or Thread open) or their derived Thread
 * unread Reply/mention counts changed for a Thread they participate in (for
 * example a new Reply, a Reply Tombstone, or an explicit Thread read). At
 * least one of the two states is non-null. The payload carries the read
 * positions (`readSequence`) and derived counts (`unreadCount`,
 * `unreadMentionCount`, `unreadReplyCount`) sufficient for sidebars and
 * Thread-root indicators to reconcile without another HTTP fetch.
 *
 * Both states can be present in one event when a Thread read also changes the
 * Member's derived Conversation `unreadMentionCount` (reading a Thread clears
 * only Reply Mentions, which are included in that Conversation's unread Mention
 * count), so sidebars and Thread indicators update atomically from one frame.
 */
export interface ReadStateUpdatedPayload {
  conversationId: string;
  conversationReadState: ConversationReadState | null;
  threadReadState: ThreadReadState | null;
}

/**
 * `user.updated` carries one User's public Workspace directory identity
 * (`id`, `handle`, `displayName`, `avatar`) after a Display name, Avatar,
 * or Custom status change. `customStatus` is always the one that counts now: without it, the
 * User has none. Never carries emails, Membership roles/statuses, or private
 * Conversation metadata (ADR-0003).
 */
export interface UserUpdatedPayload {
  user: MemberDirectoryEntry & { customStatus?: CustomStatus };
}

/** Whether an active Member currently has at least one live Workspace WebSocket. */
export type PresenceStatus = "online" | "offline";

/**
 * `presence.snapshot` is sent immediately to a newly accepted `/ws` socket and
 * carries the deduplicated list of currently online active Member IDs derived
 * strictly from live authorized WebSocket `user:<id>` tags (ADR-0007).
 */
export interface PresenceSnapshotPayload {
  onlineUserIds: string[];
}

/**
 * `presence.updated` broadcasts an active Member's `online` or `offline`
 * Presence transition when their live authorized socket count crosses `0 → 1`
 * or `1 → 0`. Never carries emails, roles, or Conversation metadata.
 */
export interface PresenceUpdatedPayload {
  userId: string;
  status: PresenceStatus;
}

/**
 * `presence.changed` carries several Members' Presence transitions in one frame, for when many
 * connect or leave at about the same time. No Member is in both lists.
 */
export interface PresenceChangedPayload {
  online: string[];
  offline: string[];
}

/** Whether a `pin.updated` event reflects a Message being pinned or unpinned. */
export type PinUpdatedAction = "pinned" | "unpinned";

/**
 * `pin.updated` broadcasts a Conversation-level Pin addition or removal (including
 * automatic unpinning when a pinned Message becomes a Tombstone) to authorized
 * Conversation members.
 */
export interface PinUpdatedPayload {
  conversationId: string;
  action: PinUpdatedAction;
  messageId: string;
  pinCount: number;
}

/**
 * `channel-members.updated` tells a Channel's members that its member list
 * changed. It says nothing about who: open tabs fetch the list again, so a late
 * or missed event cannot leave a wrong one.
 */
export interface ChannelMembersUpdatedPayload {
  /** The Channel's id. */
  conversationId: string;
}

/**
 * `notification-preference.updated` carries the acting Member's updated
 * Notification preference for one Conversation. Delivered strictly to the
 * acting Member's own open sockets (every tab), never to other Members.
 */
export interface NotificationPreferenceUpdatedPayload {
  conversationId: string;
  level: NotificationPreferenceLevel;
}

/**
 * `favorite.updated` tells a Member's own open sockets, and nobody else's, that a
 * Conversation became one of their Favorites or stopped being one.
 */
export type FavoriteUpdatedPayload = ConversationFavoriteResponse;

/**
 * `admin-reset.updated` tells one Member about the pending password reset link
 * an Admin made for them, or with null that there is none any more. Delivered
 * only to that Member's own open sockets, and never carries the link.
 */
export interface AdminResetUpdatedPayload {
  reset: AdminResetNotice | null;
}

export type MessageCreatedEvent = RealtimeEventEnvelope<"message.created", MessageCreatedPayload>;
export type MessageUpdatedEvent = RealtimeEventEnvelope<"message.updated", MessageUpdatedPayload>;
export type MessageDeletedEvent = RealtimeEventEnvelope<"message.deleted", MessageDeletedPayload>;
/** A Message is sent again because something about it changed, not its text. */
export type MessageRefreshedType = "reaction.updated" | "link-preview.updated" | "poll.updated";
export type MessageRefreshedEvent = {
  [Type in MessageRefreshedType]: RealtimeEventEnvelope<Type, MessageRefreshedPayload>;
}[MessageRefreshedType];
export type ConversationUpdatedEvent = RealtimeEventEnvelope<
  "conversation.updated",
  ConversationUpdatedPayload
>;
export type ReadStateUpdatedEvent = RealtimeEventEnvelope<
  "read-state.updated",
  ReadStateUpdatedPayload
>;
export type UserUpdatedEvent = RealtimeEventEnvelope<"user.updated", UserUpdatedPayload>;
export type PresenceSnapshotEvent = RealtimeEventEnvelope<
  "presence.snapshot",
  PresenceSnapshotPayload
>;
export type PresenceUpdatedEvent = RealtimeEventEnvelope<
  "presence.updated",
  PresenceUpdatedPayload
>;
export type PresenceChangedEvent = RealtimeEventEnvelope<
  "presence.changed",
  PresenceChangedPayload
>;
export type PinUpdatedEvent = RealtimeEventEnvelope<"pin.updated", PinUpdatedPayload>;
export type ChannelMembersUpdatedEvent = RealtimeEventEnvelope<
  "channel-members.updated",
  ChannelMembersUpdatedPayload
>;
export type ProjectUpdatedEvent = RealtimeEventEnvelope<"project.updated", ProjectUpdatedPayload>;
export type TaskUpdatedEvent = RealtimeEventEnvelope<"task.updated", TaskUpdatedPayload>;
export type WhiteboardUpdatedEvent = RealtimeEventEnvelope<
  "whiteboard.updated",
  WhiteboardUpdatedPayload
>;
export type NoteUpdatedEvent = RealtimeEventEnvelope<"note.updated", NoteUpdatedPayload>;
/** A change to a Channel's Projects, Tasks, Whiteboards, or Notes, for its members. */
export type ChannelContentEvent =
  | ProjectUpdatedEvent
  | TaskUpdatedEvent
  | WhiteboardUpdatedEvent
  | NoteUpdatedEvent;
export type FavoriteUpdatedEvent = RealtimeEventEnvelope<"favorite.updated", FavoriteUpdatedPayload>;
export type NotificationPreferenceUpdatedEvent = RealtimeEventEnvelope<
  "notification-preference.updated",
  NotificationPreferenceUpdatedPayload
>;

/**
 * `later.updated` tells one Member's own open tabs and devices that a Message
 * went on or off their private Later list, or that its Reminder changed. Nobody
 * else gets it. A deleted Message leaves the list without one, `message.deleted`
 * says enough.
 */
export interface LaterUpdatedPayload {
  messageId: string;
  saved: boolean;
  reminder: Reminder | null;
  /** What to tell the Member, only at the moment the Reminder comes due. */
  alert: PushPayload | null;
}
/**
 * Tells one Member's own open tabs that their Scheduled messages changed, with
 * how many there are now. Nobody else gets it.
 */
export type ScheduledMessagesUpdatedEvent = RealtimeEventEnvelope<
  "scheduled-messages.updated",
  ScheduledMessageCounts
>;
/** Tells one Member's own open tabs that their Quiet hours or Pause changed. Nobody else gets it. */
export type AlertSettingsUpdatedEvent = RealtimeEventEnvelope<
  "alert-settings.updated",
  { alertSettings: AlertSettings }
>;
/** Both go to everyone in the Workspace. */
export type CustomEmojiAddedEvent = RealtimeEventEnvelope<
  "custom-emoji.added",
  { customEmoji: CustomEmoji }
>;
export type CustomEmojiRemovedEvent = RealtimeEventEnvelope<"custom-emoji.removed", { id: string }>;
export type CustomEmojiEvent = CustomEmojiAddedEvent | CustomEmojiRemovedEvent;
export type LaterUpdatedEvent = RealtimeEventEnvelope<"later.updated", LaterUpdatedPayload>;
export type AdminResetUpdatedEvent = RealtimeEventEnvelope<
  "admin-reset.updated",
  AdminResetUpdatedPayload
>;
export type SessionRevokedEvent = RealtimeEventEnvelope<"session.revoked", SessionRevokedPayload>;

/**
 * `two-factor.updated` tells one Member's open sockets that something about their
 * two-factor sign-in changed. What it means differs for each session, so each
 * asks for its own state.
 */
export type TwoFactorUpdatedEvent = RealtimeEventEnvelope<
  "two-factor.updated",
  Record<string, never>
>;

/**
 * Sent once to a tab's first WebSocket when something may have changed since the
 * answer that opened Confab. The tab then loads again what is on screen.
 */
export type OpeningOutdatedEvent = RealtimeEventEnvelope<
  "opening.outdated",
  Record<string, never>
>;

/** Event types known to this build. */
export type RealtimeEvent =
  | MessageCreatedEvent
  | MessageUpdatedEvent
  | MessageDeletedEvent
  | MessageRefreshedEvent
  | ConversationUpdatedEvent
  | ReadStateUpdatedEvent
  | UserUpdatedEvent
  | PresenceSnapshotEvent
  | PresenceUpdatedEvent
  | PresenceChangedEvent
  | PinUpdatedEvent
  | ChannelMembersUpdatedEvent
  | ChannelContentEvent
  | NotificationPreferenceUpdatedEvent
  | FavoriteUpdatedEvent
  | LaterUpdatedEvent
  | ScheduledMessagesUpdatedEvent
  | AlertSettingsUpdatedEvent
  | CustomEmojiEvent
  | AdminResetUpdatedEvent
  | OpeningOutdatedEvent
  | TwoFactorUpdatedEvent
  | SessionRevokedEvent;
export type RealtimeEventType = RealtimeEvent["type"];

/** Builds the `message.created` envelope for one canonical Message. */
export function buildMessageCreatedEvent(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageCreatedEvent {
  return {
    type: "message.created",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      clientMessageId: message.clientMessageId,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

/**
 * Builds the `message.updated` envelope for one canonical edited Message.
 * `rootThread` is the root's current Thread summary for an edited Reply and
 * null for an edited root.
 */
export function buildMessageUpdatedEvent(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageUpdatedEvent {
  return {
    type: "message.updated",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

/**
 * Builds the `message.deleted` envelope for one canonical Tombstone.
 * `rootThread` is the root's updated Thread summary for a deleted Reply and
 * null for a deleted root.
 */
export function buildMessageDeletedEvent(
  message: Message,
  rootThread: ThreadSummary | null = null,
): MessageDeletedEvent {
  return {
    type: "message.deleted",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
      rootThread,
    },
  };
}

/**
 * Builds the `reaction.updated`, `link-preview.updated`, or `poll.updated` envelope for one
 * canonical Message whose Reaction summary, Link preview, or Poll changed. `message` must already be computed for the
 * receiving Member so `reactedByMe` is correct for that socket.
 */
export function buildMessageRefreshedEvent(
  type: MessageRefreshedType,
  message: Message,
): MessageRefreshedEvent {
  return {
    type,
    payload: {
      conversationId: message.conversationId,
      messageId: message.id,
      sequence: message.sequence,
      rootMessageId: message.rootMessageId,
      message,
    },
  };
}

/** Builds the `conversation.updated` envelope for one Member's Conversation summary. */
export function buildConversationUpdatedEvent(
  conversation: ConversationSummary,
): ConversationUpdatedEvent {
  return {
    type: "conversation.updated",
    payload: {
      conversationId: conversation.id,
      conversation,
      removed: false,
    },
  };
}

/** Builds the `conversation.updated` removal envelope for a Member who lost access. */
export function buildConversationRemovedEvent(conversationId: string): ConversationUpdatedEvent {
  return {
    type: "conversation.updated",
    payload: {
      conversationId,
      conversation: null,
      removed: true,
    },
  };
}

/**
 * Builds the `read-state.updated` envelope for one Member's updated
 * Conversation read state. The caller must deliver it only to that Member's
 * connections.
 */
export function buildConversationReadStateUpdatedEvent(
  readState: ConversationReadState,
): ReadStateUpdatedEvent {
  return {
    type: "read-state.updated",
    payload: {
      conversationId: readState.conversationId,
      conversationReadState: readState,
      threadReadState: null,
    },
  };
}

/**
 * Builds the `read-state.updated` envelope for one Member's updated Thread
 * read state (including `participant: false` non-participant reads, which the
 * server does not send because nothing changes for them). The caller must
 * deliver it only to that Member's connections.
 */
export function buildThreadReadStateUpdatedEvent(
  threadState: ThreadReadState,
): ReadStateUpdatedEvent {
  return {
    type: "read-state.updated",
    payload: {
      conversationId: threadState.conversationId,
      conversationReadState: null,
      threadReadState: threadState,
    },
  };
}

/**
 * Builds one `read-state.updated` envelope from any combination of derived
 * Conversation and Thread read states. Returns null when both are null. Used
 * when one Membership change affects both surfaces, for example a Thread read
 * that clears Reply Mention unread and therefore lowers the Conversation's
 * `unreadMentionCount`. The caller must deliver it only to the affected
 * Member's connections.
 */
export function buildReadStateUpdatedEvent(
  conversationReadState: ConversationReadState | null,
  threadReadState: ThreadReadState | null,
): ReadStateUpdatedEvent | null {
  if (conversationReadState === null && threadReadState === null) {
    return null;
  }
  if (
    conversationReadState !== null &&
    threadReadState !== null &&
    conversationReadState.conversationId !== threadReadState.conversationId
  ) {
    throw new RangeError(
      "Conversation and Thread read states must belong to the same Conversation.",
    );
  }
  const conversationId =
    conversationReadState?.conversationId ?? (threadReadState as ThreadReadState).conversationId;
  return {
    type: "read-state.updated",
    payload: {
      conversationId,
      conversationReadState,
      threadReadState,
    },
  };
}

export function buildTwoFactorUpdatedEvent(): TwoFactorUpdatedEvent {
  return { type: "two-factor.updated", payload: {} };
}

export function buildOpeningOutdatedEvent(): OpeningOutdatedEvent {
  return { type: "opening.outdated", payload: {} };
}

/** Builds the pre-close `session.revoked` notice for one revoked connection. */
export function buildSessionRevokedEvent(reason: RealtimeRevocationReason): SessionRevokedEvent {
  return {
    type: "session.revoked",
    payload: { reason },
  };
}

/**
 * Builds one email-free `user.updated` envelope carrying strictly the four
 * public Workspace directory fields (ID, Handle, Display name, Avatar), and the
 * Custom status when there is one. A tab from before Custom statuses ignores an
 * event with a field it doesn't know, so none is left out instead of sent as null.
 */
export function buildUserUpdatedEvent(
  user: MemberDirectoryEntry,
  customStatus: CustomStatus | null,
): UserUpdatedEvent {
  return {
    type: "user.updated",
    payload: {
      user: {
        id: user.id,
        handle: user.handle,
        displayName: user.displayName,
        avatar: {
          initials: user.avatar.initials,
          color: user.avatar.color,
          imageUrl: user.avatar.imageUrl,
        },
        ...(customStatus === null ? {} : { customStatus }),
      },
    },
  };
}

/**
 * Builds one `presence.snapshot` envelope with deduplicated, deterministically
 * sorted active online Member IDs.
 */
export function buildPresenceSnapshotEvent(
  onlineUserIds: readonly string[],
): PresenceSnapshotEvent {
  return {
    type: "presence.snapshot",
    payload: {
      onlineUserIds: [...new Set(onlineUserIds)].sort(),
    },
  };
}

/** Builds one `presence.updated` envelope for an `online` or `offline` transition. */
export function buildPresenceUpdatedEvent(
  userId: string,
  status: PresenceStatus,
): PresenceUpdatedEvent {
  return {
    type: "presence.updated",
    payload: { userId, status },
  };
}

/** Builds one `presence.changed` envelope for several transitions. */
export function buildPresenceChangedEvent(payload: PresenceChangedPayload): PresenceChangedEvent {
  return { type: "presence.changed", payload };
}

/** Builds one `pin.updated` envelope for a Conversation Pin addition or removal. */
export function buildPinUpdatedEvent(payload: PinUpdatedPayload): PinUpdatedEvent {
  return {
    type: "pin.updated",
    payload: {
      conversationId: payload.conversationId,
      action: payload.action,
      messageId: payload.messageId,
      pinCount: payload.pinCount,
    },
  };
}

/** Builds the `channel-members.updated` envelope for one Channel. */
export function buildChannelMembersUpdatedEvent(channelId: string): ChannelMembersUpdatedEvent {
  return { type: "channel-members.updated", payload: { conversationId: channelId } };
}

/**
 * Builds one `notification-preference.updated` envelope for the acting
 * Member's updated Conversation Notification preference.
 */
export function buildNotificationPreferenceUpdatedEvent(
  conversationId: string,
  level: NotificationPreferenceLevel,
): NotificationPreferenceUpdatedEvent {
  return {
    type: "notification-preference.updated",
    payload: { conversationId, level },
  };
}

/** Builds the `favorite.updated` envelope for the Member whose Favorite it is. */
export function buildFavoriteUpdatedEvent(payload: FavoriteUpdatedPayload): FavoriteUpdatedEvent {
  return { type: "favorite.updated", payload };
}

/** Builds the `alert-settings.updated` envelope for the Member whose settings changed. */
export function buildAlertSettingsUpdatedEvent(
  alertSettings: AlertSettings,
): AlertSettingsUpdatedEvent {
  return { type: "alert-settings.updated", payload: { alertSettings } };
}

/** Builds the `later.updated` envelope for the Member whose list changed. */
export function buildLaterUpdatedEvent({
  messageId,
  saved,
  reminder,
  alert,
}: LaterUpdatedPayload): LaterUpdatedEvent {
  return { type: "later.updated", payload: { messageId, saved, reminder, alert } };
}

function isReminder(value: unknown): value is Reminder {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["at", "due"]) &&
    typeof value.at === "string" &&
    Number.isFinite(Date.parse(value.at)) &&
    typeof value.due === "boolean"
  );
}

function isAlert(value: unknown): value is PushPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["title", "body", "tag", "path"]) &&
    typeof value.title === "string" &&
    typeof value.body === "string" &&
    typeof value.tag === "string" &&
    typeof value.path === "string" &&
    // A path of this site, never the address of another one.
    /^\/(?!\/)/.test(value.path)
  );
}

/** Builds the `admin-reset.updated` envelope for the Member the link is for. */
export function buildAdminResetUpdatedEvent(reset: AdminResetNotice | null): AdminResetUpdatedEvent {
  return { type: "admin-reset.updated", payload: { reset } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isConversationReadState(
  value: unknown,
  conversationId: string,
): value is ConversationReadState {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.conversationId === conversationId &&
    isNonNegativeInteger(value.readSequence) &&
    isNonNegativeInteger(value.latestSequence) &&
    value.readSequence <= value.latestSequence &&
    isNonNegativeInteger(value.readRevision) &&
    typeof value.markedUnread === "boolean" &&
    isNonNegativeInteger(value.unreadCount) &&
    isNonNegativeInteger(value.unreadMentionCount)
  );
}

function isThreadReadState(value: unknown, conversationId: string): value is ThreadReadState {
  if (!isRecord(value)) {
    return false;
  }
  if (value.conversationId !== conversationId) {
    return false;
  }
  if (typeof value.rootMessageId !== "string" || value.rootMessageId.length === 0) {
    return false;
  }
  if (typeof value.participant !== "boolean") {
    return false;
  }
  if (
    !isNonNegativeInteger(value.latestSequence) ||
    !isNonNegativeInteger(value.readRevision) ||
    typeof value.markedUnread !== "boolean" ||
    !isNonNegativeInteger(value.unreadReplyCount) ||
    !isNonNegativeInteger(value.unreadMentionCount)
  ) {
    return false;
  }
  if (!value.participant) {
    return value.readSequence === null && value.unreadReplyCount === 0;
  }
  return isNonNegativeInteger(value.readSequence) && value.readSequence <= value.latestSequence;
}

function isAttachmentSummary(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.filename === "string" &&
    value.filename.length > 0 &&
    typeof value.contentType === "string" &&
    value.contentType.length > 0 &&
    typeof value.byteSize === "number" &&
    Number.isFinite(value.byteSize) &&
    value.byteSize > 0 &&
    (value.voiceDurationMs === undefined ||
      (isNonNegativeInteger(value.voiceDurationMs) && value.voiceDurationMs > 0)) &&
    (value.preview === undefined ||
      (isRecord(value.preview) &&
        isNonNegativeInteger(value.preview.width) &&
        value.preview.width > 0 &&
        isNonNegativeInteger(value.preview.height) &&
        value.preview.height > 0))
  );
}

const MENTION_REFERENCE_KEYS = ["avatar", "displayName", "handle", "id"] as const;
const USER_UPDATED_PAYLOAD_KEYS = ["user"] as const;
const PRESENCE_SNAPSHOT_PAYLOAD_KEYS = ["onlineUserIds"] as const;
const PRESENCE_UPDATED_PAYLOAD_KEYS = ["status", "userId"] as const;
const PRESENCE_CHANGED_PAYLOAD_KEYS = ["offline", "online"] as const;
const PIN_UPDATED_PAYLOAD_KEYS = ["action", "conversationId", "messageId", "pinCount"] as const;
const CHANNEL_MEMBERS_UPDATED_PAYLOAD_KEYS = ["conversationId"] as const;
const NOTIFICATION_PREFERENCE_UPDATED_PAYLOAD_KEYS = ["conversationId", "level"] as const;

function isAdminResetNotice(value: unknown): value is AdminResetNotice {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["id", "createdBy", "createdAt", "expiresAt"]) &&
    typeof value.id === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.expiresAt === "string" &&
    isRecord(value.createdBy) &&
    hasExactKeys(value.createdBy, ["id", "handle", "displayName"]) &&
    typeof value.createdBy.id === "string" &&
    typeof value.createdBy.handle === "string" &&
    typeof value.createdBy.displayName === "string"
  );
}

function isUniqueNonEmptyStringList(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) {
      return false;
    }
    seen.add(entry);
  }
  return true;
}

/**
 * Strict email-free User directory identity check for Mentions and `user.updated` events:
 * exactly the four public fields (`id`, `handle`, `displayName`, `avatar`) and
 * nothing else, with `isAvatar` enforcing exact Avatar keys and `imageUrl`.
 */
function isUserDirectoryIdentity(value: unknown): value is MemberDirectoryEntry {
  if (!isRecord(value) || !hasExactKeys(value, MENTION_REFERENCE_KEYS)) {
    return false;
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    return false;
  }
  if (typeof value.handle !== "string" || !/^[a-z0-9_-]{2,32}$/.test(value.handle)) {
    return false;
  }
  if (typeof value.displayName !== "string" || value.displayName.trim().length === 0) {
    return false;
  }
  return isAvatar(value.avatar);
}

/** The User of a `user.updated` event: the directory identity, with or without a Custom status. */
function isUpdatedUser(value: unknown): value is UserUpdatedPayload["user"] {
  if (!isRecord(value) || !Object.hasOwn(value, "customStatus")) {
    return isUserDirectoryIdentity(value);
  }
  const { customStatus, ...identity } = value;
  return isCustomStatus(customStatus) && isUserDirectoryIdentity(identity);
}

/**
 * Strict email-free Mention reference check: reuses `isUserDirectoryIdentity`
 * (exact four public fields and no emails) and additionally rejects reserved
 * channel-wide words that are never valid Mentions.
 */
function isMentionReference(value: unknown): value is MessageMention {
  return isUserDirectoryIdentity(value) && !isReservedMentionHandle(value.handle);
}

/**
 * Validates a Message's structured Mention list: an array of unique Mention
 * references. A Message mentions each Member at most once even when the Handle
 * appears several times in its body, and a Tombstone carries no Mentions.
 */
function isMentionList(value: unknown): value is MessageMention[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const ids = new Set<string>();
  const handles = new Set<string>();
  for (const entry of value) {
    if (!isMentionReference(entry)) {
      return false;
    }
    if (ids.has(entry.id) || handles.has(entry.handle)) {
      return false;
    }
    ids.add(entry.id);
    handles.add(entry.handle);
  }
  return true;
}

function isLinkPreview(value: unknown): value is LinkPreview {
  if (!isRecord(value)) {
    return false;
  }
  const { title, description, picture } = value;
  return (
    typeof value.id === "string" &&
    typeof value.url === "string" &&
    (title === null || typeof title === "string") &&
    (description === null || typeof description === "string") &&
    (picture === null ||
      (isRecord(picture) &&
        isNonNegativeInteger(picture.width) &&
        isNonNegativeInteger(picture.height)))
  );
}

function isPoll(value: unknown): value is Poll {
  return (
    isRecord(value) &&
    typeof value.multiple === "boolean" &&
    (value.closedAt === null || typeof value.closedAt === "string") &&
    isNonNegativeInteger(value.version) &&
    Array.isArray(value.options) &&
    value.options.every(
      (option) =>
        isRecord(option) &&
        typeof option.text === "string" &&
        Array.isArray(option.voters) &&
        option.voters.every(isUserDirectoryIdentity),
    )
  );
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) {
    return false;
  }
  const author = value.author;
  if (!isRecord(author) || !isAvatar(author.avatar)) {
    return false;
  }
  const rootMessageId = value.rootMessageId;
  if (rootMessageId !== null && typeof rootMessageId !== "string") {
    return false;
  }
  const threadValid =
    rootMessageId === null ? isThreadSummary(value.thread) : value.thread === null;
  if (!isReactionSummaryList(value.reactions)) {
    return false;
  }
  if (
    typeof value.reactionsVersion !== "number" ||
    !Number.isInteger(value.reactionsVersion) ||
    value.reactionsVersion < 0
  ) {
    return false;
  }
  if (
    !isNonNegativeInteger(value.linkPreviewVersion) ||
    !(value.linkPreview === null || (value.deletedAt === null && isLinkPreview(value.linkPreview)))
  ) {
    return false;
  }
  if (value.poll !== undefined && (value.deletedAt !== null || !isPoll(value.poll))) {
    return false;
  }
  if (!isMentionList(value.mentions)) {
    return false;
  }
  const { channelMention } = value;
  if (channelMention !== null && channelMention !== "channel" && channelMention !== "here") {
    return false;
  }
  // Only a live root Message carries a Channel-wide Mention.
  if (channelMention !== null && (rootMessageId !== null || value.deletedAt !== null)) {
    return false;
  }
  // A Tombstone always exposes an empty Reaction summary and no Mentions.
  if (
    typeof value.deletedAt === "string" &&
    (value.reactions.length > 0 || value.mentions.length > 0)
  ) {
    return false;
  }
  const attachmentsValid =
    Array.isArray(value.attachments) && value.attachments.every(isAttachmentSummary);
  // A Tombstone never exposes Attachments; a live Message carries a valid list.
  const attachmentsConsistent =
    attachmentsValid &&
    (value.deletedAt === null || (value.attachments as unknown[]).length === 0);
  // Viewer-specific Thread fields: a boolean participation flag and a
  // non-negative unread Reply count that only a participating root can carry.
  const threadParticipantValid = typeof value.threadParticipant === "boolean";
  const unreadReplyCountValid = isNonNegativeInteger(value.unreadReplyCount);
  const threadViewerConsistent =
    threadParticipantValid &&
    unreadReplyCountValid &&
    (rootMessageId === null
      ? value.threadParticipant === true || value.unreadReplyCount === 0
      : value.threadParticipant === false && value.unreadReplyCount === 0);
  return (
    typeof value.id === "string" &&
    typeof value.conversationId === "string" &&
    typeof value.sequence === "number" &&
    typeof value.body === "string" &&
    attachmentsConsistent &&
    typeof value.clientMessageId === "string" &&
    threadValid &&
    threadViewerConsistent &&
    typeof value.createdAt === "string" &&
    (value.editedAt === null || typeof value.editedAt === "string") &&
    (value.deletedAt === null || typeof value.deletedAt === "string") &&
    typeof author.id === "string" &&
    typeof author.handle === "string" &&
    typeof author.displayName === "string"
  );
}

function isConversationSummary(value: unknown): value is ConversationSummary {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind !== "channel" && value.kind !== "dm") {
    return false;
  }
  if (value.kind === "channel") {
    if (!isRecord(value.channel)) {
      return false;
    }
    if (value.channel.topic !== null && typeof value.channel.topic !== "string") {
      return false;
    }
    if (value.channel.archivedAt !== null && typeof value.channel.archivedAt !== "string") {
      return false;
    }
    if (!Array.isArray(value.channel.previousSlugs)) {
      return false;
    }
  }
  if (value.kind === "dm") {
    if (!isRecord(value.dm)) {
      return false;
    }
    if (!isRecord(value.dm.counterpart) && !Array.isArray(value.dm.group)) {
      return false;
    }
  }
  return (
    typeof value.id === "string" &&
    (value.lastActivityAt === null || typeof value.lastActivityAt === "string") &&
    isNonNegativeInteger(value.unreadCount) &&
    isNonNegativeInteger(value.unreadMentionCount) &&
    isNonNegativeInteger(value.unreadThreadReplyCount) &&
    Array.isArray(value.unreadThreads) &&
    value.unreadThreads.every((id) => typeof id === "string") &&
    isNotificationPreferenceLevel(value.notificationPreference) &&
    (value.favoritedAt === null || typeof value.favoritedAt === "string")
  );
}

/**
 * Validates the shared routing shape of `message.updated` and `message.deleted`
 * payloads: the top-level conversation, sequence, and root fields must agree
 * with the canonical Message, a root must carry no `rootThread`, and a Reply
 * must carry a well-formed one.
 */
function parseMessageMutationPayload(
  payload: Record<string, unknown>,
): { message: Message; rootThread: ThreadSummary | null } | null {
  if (
    typeof payload.conversationId !== "string" ||
    typeof payload.sequence !== "number" ||
    (payload.rootMessageId !== null && typeof payload.rootMessageId !== "string") ||
    (payload.rootThread !== null && !isThreadSummary(payload.rootThread)) ||
    !isMessage(payload.message)
  ) {
    return null;
  }
  if (payload.rootMessageId === null && payload.rootThread !== null) {
    return null;
  }
  if (payload.rootMessageId !== null && !isThreadSummary(payload.rootThread)) {
    return null;
  }
  if (
    payload.message.conversationId !== payload.conversationId ||
    payload.message.sequence !== payload.sequence ||
    payload.message.rootMessageId !== payload.rootMessageId
  ) {
    return null;
  }
  return {
    message: payload.message,
    rootThread: payload.rootThread as ThreadSummary | null,
  };
}

/**
 * Validates and narrows one parsed frame into a known realtime event. Returns
 * null for malformed frames, unknown event types, and events whose payload
 * contradicts itself (for example a summary for another Conversation); the
 * client ignores these rather than trusting them.
 */
export function parseRealtimeEvent(raw: unknown): RealtimeEvent | null {
  if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.payload)) {
    return null;
  }
  const payload = raw.payload;

  if (raw.type === "message.created") {
    if (
      typeof payload.conversationId !== "string" ||
      typeof payload.sequence !== "number" ||
      typeof payload.clientMessageId !== "string" ||
      (payload.rootMessageId !== null && typeof payload.rootMessageId !== "string") ||
      (payload.rootThread !== null && !isThreadSummary(payload.rootThread)) ||
      !isMessage(payload.message)
    ) {
      return null;
    }
    if (payload.rootMessageId === null && payload.rootThread !== null) {
      return null;
    }
    if (payload.rootMessageId !== null && !isThreadSummary(payload.rootThread)) {
      return null;
    }
    if (
      payload.message.conversationId !== payload.conversationId ||
      payload.message.sequence !== payload.sequence ||
      payload.message.clientMessageId !== payload.clientMessageId ||
      payload.message.rootMessageId !== payload.rootMessageId
    ) {
      return null;
    }
    return { type: "message.created", payload: payload as unknown as MessageCreatedPayload };
  }

  if (raw.type === "message.updated") {
    const parsed = parseMessageMutationPayload(payload);
    if (parsed === null) {
      return null;
    }
    // An edit always sets editedAt and never produces a Tombstone.
    if (parsed.message.editedAt === null || parsed.message.deletedAt !== null) {
      return null;
    }
    return { type: "message.updated", payload: payload as unknown as MessageUpdatedPayload };
  }

  if (raw.type === "message.deleted") {
    const parsed = parseMessageMutationPayload(payload);
    if (parsed === null) {
      return null;
    }
    // A deletion always produces a content-free Tombstone with no Attachments,
    // Reactions, or Mentions.
    if (
      parsed.message.deletedAt === null ||
      parsed.message.body !== "" ||
      parsed.message.attachments.length !== 0 ||
      parsed.message.reactions.length !== 0 ||
      parsed.message.mentions.length !== 0
    ) {
      return null;
    }
    return { type: "message.deleted", payload: payload as unknown as MessageDeletedPayload };
  }

  if (
    raw.type === "reaction.updated" ||
    raw.type === "link-preview.updated" ||
    raw.type === "poll.updated"
  ) {
    if (
      typeof payload.conversationId !== "string" ||
      typeof payload.messageId !== "string" ||
      typeof payload.sequence !== "number" ||
      (payload.rootMessageId !== null && typeof payload.rootMessageId !== "string") ||
      !isMessage(payload.message)
    ) {
      return null;
    }
    // The routing fields must agree with the canonical Message, and none of
    // these events ever carries a Tombstone.
    if (
      payload.message.id !== payload.messageId ||
      payload.message.conversationId !== payload.conversationId ||
      payload.message.sequence !== payload.sequence ||
      payload.message.rootMessageId !== payload.rootMessageId ||
      payload.message.deletedAt !== null
    ) {
      return null;
    }
    return { type: raw.type, payload: payload as unknown as MessageRefreshedPayload };
  }

  if (raw.type === "conversation.updated") {
    if (typeof payload.conversationId !== "string" || typeof payload.removed !== "boolean") {
      return null;
    }
    if (payload.conversation === null) {
      if (!payload.removed) {
        return null;
      }
    } else if (isConversationSummary(payload.conversation)) {
      if (payload.conversation.id !== payload.conversationId || payload.removed) {
        return null;
      }
    } else {
      return null;
    }
    return { type: "conversation.updated", payload: payload as unknown as ConversationUpdatedPayload };
  }

  if (raw.type === "read-state.updated") {
    if (typeof payload.conversationId !== "string" || payload.conversationId.length === 0) {
      return null;
    }
    if (
      payload.conversationReadState === undefined ||
      payload.threadReadState === undefined
    ) {
      return null;
    }
    const conversationReadState = payload.conversationReadState;
    const threadReadState = payload.threadReadState;
    if (
      conversationReadState !== null &&
      !isConversationReadState(conversationReadState, payload.conversationId)
    ) {
      return null;
    }
    if (
      threadReadState !== null &&
      !isThreadReadState(threadReadState, payload.conversationId)
    ) {
      return null;
    }
    if (conversationReadState === null && threadReadState === null) {
      return null;
    }
    return { type: "read-state.updated", payload: payload as unknown as ReadStateUpdatedPayload };
  }

  if (raw.type === "user.updated") {
    if (
      !hasExactKeys(payload, USER_UPDATED_PAYLOAD_KEYS) ||
      !isUpdatedUser(payload.user)
    ) {
      return null;
    }
    return { type: "user.updated", payload: { user: payload.user } };
  }

  if (raw.type === "presence.snapshot") {
    if (
      !hasExactKeys(payload, PRESENCE_SNAPSHOT_PAYLOAD_KEYS) ||
      !isUniqueNonEmptyStringList(payload.onlineUserIds)
    ) {
      return null;
    }
    return {
      type: "presence.snapshot",
      payload: { onlineUserIds: [...payload.onlineUserIds] },
    };
  }

  if (raw.type === "presence.updated") {
    if (
      !hasExactKeys(payload, PRESENCE_UPDATED_PAYLOAD_KEYS) ||
      typeof payload.userId !== "string" ||
      payload.userId.length === 0 ||
      (payload.status !== "online" && payload.status !== "offline")
    ) {
      return null;
    }
    return {
      type: "presence.updated",
      payload: { userId: payload.userId, status: payload.status },
    };
  }

  if (raw.type === "presence.changed") {
    if (
      !hasExactKeys(payload, PRESENCE_CHANGED_PAYLOAD_KEYS) ||
      !isUniqueNonEmptyStringList(payload.online) ||
      !isUniqueNonEmptyStringList(payload.offline)
    ) {
      return null;
    }
    return {
      type: "presence.changed",
      payload: { online: [...payload.online], offline: [...payload.offline] },
    };
  }

  if (raw.type === "pin.updated") {
    if (
      !hasExactKeys(payload, PIN_UPDATED_PAYLOAD_KEYS) ||
      typeof payload.conversationId !== "string" ||
      payload.conversationId.length === 0 ||
      (payload.action !== "pinned" && payload.action !== "unpinned") ||
      typeof payload.messageId !== "string" ||
      payload.messageId.length === 0 ||
      !isNonNegativeInteger(payload.pinCount)
    ) {
      return null;
    }
    return {
      type: "pin.updated",
      payload: {
        conversationId: payload.conversationId,
        action: payload.action,
        messageId: payload.messageId,
        pinCount: payload.pinCount,
      },
    };
  }

  if (raw.type === "channel-members.updated") {
    if (
      !hasExactKeys(payload, CHANNEL_MEMBERS_UPDATED_PAYLOAD_KEYS) ||
      typeof payload.conversationId !== "string" ||
      payload.conversationId.length === 0
    ) {
      return null;
    }
    return {
      type: "channel-members.updated",
      payload: { conversationId: payload.conversationId },
    };
  }

  if (raw.type === "project.updated") {
    return isProjectUpdatedPayload(payload) ? { type: "project.updated", payload } : null;
  }

  if (raw.type === "task.updated") {
    return isTaskUpdatedPayload(payload) ? { type: "task.updated", payload } : null;
  }

  if (raw.type === "whiteboard.updated") {
    return isWhiteboardUpdatedPayload(payload) ? { type: "whiteboard.updated", payload } : null;
  }

  if (raw.type === "note.updated") {
    return isNoteUpdatedPayload(payload) ? { type: "note.updated", payload } : null;
  }

  if (raw.type === "notification-preference.updated") {
    if (
      !hasExactKeys(payload, NOTIFICATION_PREFERENCE_UPDATED_PAYLOAD_KEYS) ||
      typeof payload.conversationId !== "string" ||
      payload.conversationId.length === 0 ||
      !isNotificationPreferenceLevel(payload.level)
    ) {
      return null;
    }
    return {
      type: "notification-preference.updated",
      payload: { conversationId: payload.conversationId, level: payload.level },
    };
  }

  if (raw.type === "favorite.updated") {
    const { conversationId, favoritedAt } = payload;
    return hasExactKeys(payload, ["conversationId", "favoritedAt"]) &&
      typeof conversationId === "string" &&
      conversationId !== "" &&
      (favoritedAt === null || typeof favoritedAt === "string")
      ? buildFavoriteUpdatedEvent({ conversationId, favoritedAt })
      : null;
  }

  if (raw.type === "alert-settings.updated") {
    return hasExactKeys(payload, ["alertSettings"]) && isAlertSettings(payload.alertSettings)
      ? buildAlertSettingsUpdatedEvent(payload.alertSettings)
      : null;
  }

  if (raw.type === "custom-emoji.added") {
    return hasExactKeys(payload, ["customEmoji"]) && isCustomEmoji(payload.customEmoji)
      ? { type: "custom-emoji.added", payload: { customEmoji: payload.customEmoji } }
      : null;
  }

  if (raw.type === "custom-emoji.removed") {
    return hasExactKeys(payload, ["id"]) && typeof payload.id === "string" && payload.id !== ""
      ? { type: "custom-emoji.removed", payload: { id: payload.id } }
      : null;
  }

  if (raw.type === "later.updated") {
    const { messageId, saved, reminder, alert } = payload;
    return hasExactKeys(payload, ["messageId", "saved", "reminder", "alert"]) &&
      typeof messageId === "string" &&
      messageId.length > 0 &&
      typeof saved === "boolean" &&
      (reminder === null || isReminder(reminder)) &&
      (alert === null || isAlert(alert))
      ? buildLaterUpdatedEvent({ messageId, saved, reminder, alert })
      : null;
  }

  if (raw.type === "scheduled-messages.updated") {
    const { waiting, failed } = payload;
    return hasExactKeys(payload, ["waiting", "failed"]) &&
      isNonNegativeInteger(waiting) &&
      isNonNegativeInteger(failed)
      ? { type: "scheduled-messages.updated", payload: { waiting, failed } }
      : null;
  }

  if (raw.type === "admin-reset.updated") {
    return hasExactKeys(payload, ["reset"]) &&
      (payload.reset === null || isAdminResetNotice(payload.reset))
      ? { type: "admin-reset.updated", payload: { reset: payload.reset } }
      : null;
  }

  if (raw.type === "two-factor.updated") {
    return hasExactKeys(payload, []) ? buildTwoFactorUpdatedEvent() : null;
  }

  if (raw.type === "opening.outdated") {
    return hasExactKeys(payload, []) ? buildOpeningOutdatedEvent() : null;
  }

  if (raw.type === "session.revoked") {
    if (
      payload.reason !== REALTIME_CLOSE_REASONS.sessionRevoked &&
      payload.reason !== REALTIME_CLOSE_REASONS.membershipDeactivated
    ) {
      return null;
    }
    return { type: "session.revoked", payload: payload as unknown as SessionRevokedPayload };
  }

  return null;
}

/** Parses one raw WebSocket text frame; malformed JSON is ignored like any unknown event. */
export function parseRealtimeEventJson(text: string): RealtimeEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  return parseRealtimeEvent(parsed);
}

/** Base delay before the first reconnect attempt. */
export const RECONNECT_BASE_DELAY_MS = 500;

/** Upper bound on any reconnect delay. Reconnects keep retrying at this cap. */
export const RECONNECT_MAX_DELAY_MS = 10_000;

/** Fraction of a delay that may be added or removed as jitter. */
export const RECONNECT_JITTER_RATIO = 0.25;

/**
 * Bounded exponential backoff with jitter for the nth reconnect attempt
 * (0-based). Delays start at `RECONNECT_BASE_DELAY_MS`, double per attempt,
 * never exceed `RECONNECT_MAX_DELAY_MS`, and are spread by ±25% using
 * `random` (injectable for tests) so tabs do not reconnect in lockstep.
 */
export function computeReconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exponential = Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * 2 ** safeAttempt,
  );
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const jittered =
    exponential * (1 - RECONNECT_JITTER_RATIO + 2 * RECONNECT_JITTER_RATIO * unit);
  return Math.round(Math.min(RECONNECT_MAX_DELAY_MS, Math.max(0, jittered)));
}

/**
 * Derives the same-origin WebSocket URL from the page's location: `wss:` for
 * HTTPS pages and `ws:` for HTTP pages, on the same host and port. This makes
 * the client work against the Vite dev proxy, workerd in tests, and Caddy in
 * production without configuration.
 */
export function buildRealtimeUrl(
  location: { protocol: string; host: string },
  path: string = REALTIME_PATH,
): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${path}`;
}

/** Whether a request carries a WebSocket upgrade. */
export function isWebSocketUpgradeRequest(headers: Headers): boolean {
  return headers.get("upgrade")?.trim().toLowerCase() === "websocket";
}
