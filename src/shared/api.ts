/**
 * Shared API response types and pure derivation helpers used by both the
 * Worker and the web client. Keep these aligned with the HTTP contracts.
 */
import type { Avatar } from "./avatar";
import type { BackupStatus } from "./backup-status";
import type { BotReads } from "./bots";
import type { PictureSize } from "./picture-bytes";
import type { TwoFactorState } from "./two-factor";

export type { Avatar };

export type Role = "admin" | "member";
export type MembershipStatus = "active" | "deactivated";
export type ChannelVisibility = "public" | "private";
export type OneTimeTokenStatus = "pending" | "used" | "revoked" | "expired";
export type InviteStatus = OneTimeTokenStatus;
export type PasswordResetStatus = OneTimeTokenStatus;

export interface PublicUser {
  id: string;
  email: string;
  handle: string;
  displayName: string;
  avatar: Avatar;
  createdAt: string;
}

export interface MembershipSummary {
  role: Role;
  status: MembershipStatus;
  createdAt: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  createdAt: string;
}

export interface ChannelSummary {
  id: string;
  slug: string;
  visibility: ChannelVisibility;
  isGeneral: boolean;
  joined: boolean;
  /** Optional Channel topic (1-250 Unicode code points), or null when unset. */
  topic: string | null;
  /** When the Channel was archived, which makes it read-only; null while it is in use. */
  archivedAt: string | null;
  /** Names it had before, which its links may still use ("findChannelBySlug" in channels.ts). */
  previousSlugs: PreviousChannelSlug[];
}

/** An earlier name of a Channel. */
export interface PreviousChannelSlug {
  slug: string;
  /** When the Channel gave the name up. */
  until: string;
}

/** Response of PATCH /api/channels/:channelId/name. */
export interface RenameChannelResponse {
  channel: ChannelSummary;
}

/** Response of POST /api/channels/:channelId/archive and /restore. */
export interface ArchiveChannelResponse {
  channel: ChannelSummary;
}

/** Response of PATCH /api/channels/:channelId/topic. */
export interface UpdateChannelTopicResponse {
  channel: ChannelSummary;
}

/** Response of GET /api/channels: public Channels only, `#general` first. */
export interface ChannelDirectoryResponse {
  channels: ChannelSummary[];
}

/** Response of POST /api/channels: the created Channel with the creator joined. */
export interface CreateChannelResponse {
  channel: ChannelSummary;
}

/** Response of POST /api/channels/:channelId/join. */
export interface JoinChannelResponse {
  channel: ChannelSummary;
}

/** Response of POST /api/channels/:channelId/leave. */
export interface LeaveChannelResponse {
  channel: ChannelSummary;
}

export type ConversationKind = "channel" | "dm";
export type NotificationPreferenceLevel = "all" | "mentions" | "muted";

/** Whether a value is a valid Conversation Notification preference level. */
export function isNotificationPreferenceLevel(
  value: unknown,
): value is NotificationPreferenceLevel {
  return value === "all" || value === "mentions" || value === "muted";
}

/** Default Notification preference when no explicit row exists: `all` for DMs, `mentions` for Channels. */
export function defaultNotificationPreference(
  kind: ConversationKind,
): NotificationPreferenceLevel {
  return kind === "dm" ? "all" : "mentions";
}

/**
 * Email-free display data for the other people in a DM, from the acting Member's
 * perspective: one `counterpart`, or in a group DM the 2 to 8 others, ordered by
 * Handle. The acting Member is never included. `counterpart` is null in a group,
 * so that nothing can take it for a DM with one of them.
 */
export type DirectMessageSummary =
  | { counterpart: MemberDirectoryEntry; group?: undefined }
  | { counterpart: null; group: MemberDirectoryEntry[] };

/**
 * Sidebar entry for one Conversation the acting Member can access. Channel
 * entries carry their Channel summary and `dm: null`; DM entries carry
 * `channel: null` and the other people's email-free display data.
 * `lastActivityAt` and the derived unread counts are computed on every read
 * (never stored counters).
 */
export interface ConversationSummary {
  /** Conversation ID; equal to the Channel ID for Channel conversations. */
  id: string;
  kind: ConversationKind;
  /** Channel metadata for Channel conversations; null for DMs. */
  channel: ChannelSummary | null;
  /** Display data of the other people for DM conversations; null for Channels. */
  dm: DirectMessageSummary | null;
  /** Newest root Message timestamp; null while the Conversation has no Messages. */
  lastActivityAt: string | null;
  /**
   * Derived unread root Message count for the acting Member: root Messages after
   * the Member's Conversation read position that the Member did not author and
   * that are not Tombstones. Replies never contribute. The count stops at
   * `UNREAD_COUNT_CAP` (`src/shared/read-state.ts`): below it the value is
   * exact, and the cap itself means "the cap or more" (shown as "99+").
   */
  unreadCount: number;
  /**
   * Derived unread direct-Mention count for the acting Member in this
   * Conversation: root Mentions after the Conversation read position plus Reply
   * Mentions after their Thread participant read position, excluding
   * Tombstones. Replies and Mentions never inflate `unreadCount`.
   */
  unreadMentionCount: number;
  /**
   * Derived unread non-Mention Reply count for the acting Member across
   * Threads they participate in within this Conversation: non-Tombstone
   * Replies by others after each participated Thread's read position,
   * excluding Replies that directly mention the acting Member (already
   * counted in `unreadMentionCount`) so tab-title / favicon alert counts
   * never double-count across reloads.
   */
  unreadThreadReplyCount: number;
  /**
   * The root IDs of the Threads here in which the acting Member has unread
   * Replies (`unreadReplyCount` over 0), at most `UNREAD_THREADS_CAP`. IDs and
   * not a number, so that a later event about one Thread can be counted.
   */
  unreadThreads: string[];
  /**
   * Acting Member's effective Notification preference for this Conversation
   * (`all`, `mentions`, or `muted`), defaulting to `all` for DMs and
   * `mentions` for Channels when no explicit preference is stored.
   */
  notificationPreference: NotificationPreferenceLevel;
  /** When the acting Member made it a Favorite, or null. The earliest is on top. */
  favoritedAt: string | null;
}

/** Response of PUT /api/conversations/:conversationId/favorite, and what `favorite.updated` carries. */
export interface ConversationFavoriteResponse {
  conversationId: string;
  favoritedAt: string | null;
}

/** Response of PUT /api/conversations/:conversationId/notifications. */
export interface ConversationNotificationPreferenceResponse {
  conversationId: string;
  level: NotificationPreferenceLevel;
}

/** Response of GET /api/conversations: the acting Member's sidebar summaries. */
export interface ConversationListResponse {
  conversations: ConversationSummary[];
}

/**
 * Viewer-specific Conversation read state: the requesting Member's highest
 * read Conversation sequence plus derived counts. `readSequence` is
 * capped at the newest Message; it is `0` when the Member has no stored
 * position (for example a newly created DM's recipient). `latestSequence` is
 * the Conversation's sequence counter (including Replies). `unreadCount`
 * counts root Messages after `readSequence` excluding the Member's own
 * Messages and Tombstones; Replies never contribute. It stops at
 * `UNREAD_COUNT_CAP`: exact below the cap, "the cap or more" at it.
 * `unreadMentionCount` is the Member's derived unread direct-Mention count: root Mentions after
 * `readSequence` plus Reply Mentions after their Thread participant read
 * position, excluding Tombstones. Reading the Conversation clears only root
 * Mentions; reading a Thread clears only Reply Mentions.
 */
export interface ConversationReadState {
  conversationId: string;
  readSequence: number;
  /** Grows with every change of `readSequence`, so it says which of two states is newer. */
  readRevision: number;
  /** The last change was the Member marking a Message unread. */
  markedUnread: boolean;
  latestSequence: number;
  unreadCount: number;
  unreadMentionCount: number;
}

/**
 * Viewer-specific Thread read state for one root Message. `participant` is
 * true when the requesting Member is a Thread participant (root author, Reply
 * author, or — from ticket 17 — a mentioned Member). Participants have a
 * stored `readSequence` capped at the Thread's `latestSequence` (the newest
 * Reply sequence, or the root sequence when there are no Replies); their
 * `unreadReplyCount` counts Replies after that position that the participant
 * did not author and that are not Tombstones. Non-participants can read the
 * Thread but have `readSequence: null`, `unreadReplyCount: 0`, and no Thread
 * unread indicator; marking a non-participant's Thread read is a no-op.
 * `unreadMentionCount` counts unread Reply Mentions in this Thread for the
 * participant (Reply Mentions after the participant's Thread read position);
 * root Mentions belong to the Conversation and never count here.
 * Non-participants always have `unreadMentionCount: 0`.
 */
export interface ThreadReadState {
  conversationId: string;
  rootMessageId: string;
  participant: boolean;
  readSequence: number | null;
  /** As in `ConversationReadState`; 0 for someone who takes no part in the Thread. */
  readRevision: number;
  markedUnread: boolean;
  latestSequence: number;
  unreadReplyCount: number;
  unreadMentionCount: number;
}

/**
 * Response of POST /api/conversations/:conversationId/read: the requesting
 * Member's updated Conversation read state after the monotonic, capped
 * advance. An older or already-read submission is a safe no-op that returns
 * the current state.
 */
export interface ConversationReadResponse {
  readState: ConversationReadState;
}

/**
 * Response of POST /api/conversations/:conversationId/threads/:rootMessageId/read:
 * the requesting Member's Thread read state after the monotonic, capped
 * advance. Non-participants receive `participant: false`, `readSequence: null`,
 * and `unreadReplyCount: 0` with no state change.
 */
export interface ThreadReadResponse {
  threadState: ThreadReadState;
}

/**
 * Body of POST /api/conversations/:conversationId/unread and of
 * POST /api/conversations/:conversationId/threads/:rootMessageId/unread: the
 * first Message (or Reply) that is unread again. They answer like the "read" routes.
 */
export interface MarkUnreadRequest {
  messageId: string;
}

/** Email-free author reference attached to a Message. */
export interface MessageAuthor {
  id: string;
  handle: string;
  displayName: string;
  avatar: Avatar;
}

/**
 * One Reaction group on a Message: a single Unicode emoji with the distinct
 * Members who reacted using it. `count` always equals `reactors.length`.
 * `reactors` carries email-free author references only, ordered by reaction
 * creation time and then User ID; groups are ordered by `count` descending and
 * then by emoji in Unicode code-point order, so summaries are deterministic
 * across reads and realtime events. `reactedByMe` is computed for the acting
 * Member, making the summary viewer-specific.
 */
export interface ReactionSummary {
  emoji: string;
  count: number;
  reactors: MessageAuthor[];
  reactedByMe: boolean;
}

/** Choices that Members vote for. Everyone who can read the Message sees who voted. */
export interface Poll {
  /** `voters` is in the order in which they voted. */
  options: { text: string; voters: MessageAuthor[] }[];
  /** Whether a Member may choose more than one. */
  multiple: boolean;
  closedAt: string | null;
  /** Counts the changes, to order snapshots and events. */
  version: number;
}

/**
 * Derived Thread metadata carried by a root Message. `replyCount` counts the
 * Thread's non-Tombstone Replies; `lastReplyAt` and `lastReplyAuthor` identify
 * the highest-sequence non-Tombstone Reply (both null while there are none).
 * Tombstoned Replies remain readable placeholders in the Thread but no longer
 * count toward this summary. `version` is a monotonic revision for the root's
 * Thread metadata: every Reply creation or deletion increments it so clients
 * can order snapshots and realtime events even when `replyCount` decreases.
 * Replies themselves are normal Messages with `rootMessageId` set and
 * `thread: null`.
 */
export interface ThreadSummary {
  replyCount: number;
  lastReplyAt: string | null;
  lastReplyAuthor: MessageAuthor | null;
  version: number;
}

/**
 * Metadata for one Attachment linked to a Message. Bytes are never inlined in
 * API JSON: clients fetch them from `/api/attachments/:id`, which streams from
 * the Worker and enforces the Attachment's Conversation access. The DTO never
 * exposes the R2 object key, uploader, or any public/presigned URL.
 */
export interface Attachment {
  /** Opaque Attachment ID; the download path is built from it, never from the filename. */
  id: string;
  /** Original filename captured at upload (sanitized metadata, not a path). */
  filename: string;
  /** Stored media type; safe raster images (PNG/JPEG/GIF/WebP) preview inline. */
  contentType: string;
  /** Exact byte size of the stored file. */
  byteSize: number;
  /** The length of a Voice message that was recorded in the app. Other files don't have it. */
  voiceDurationMs?: number;
  /** The size in pixels of the small picture that stands for a large photo. Without it, the file itself is shown. */
  preview?: PictureSize;
}

/** Response of PUT /api/attachments/:attachmentId/preview: the pending Attachment, now with `preview`. */
export interface AttachmentPreviewResponse {
  attachment: Attachment;
}

/**
 * Response of POST /api/attachments: the pending Attachment owned by the
 * uploader plus the instant after which it expires (24 hours by default) if it
 * is not claimed by a Message. Pending Attachments are invisible to others and
 * cannot be downloaded until claimed.
 */
export interface UploadAttachmentResponse {
  attachment: Attachment;
  expiresAt: string;
}

/**
 * Email-free reference to one Member addressed by a direct `@handle` Mention
 * in a Message. Mentions resolve only to active Members with access to the
 * Message's Conversation at write time; unknown, inactive, and non-member
 * handle text stays plain text and creates no Mention.
 * `mentions` is ordered by Handle ascending and never contains email addresses.
 */
export type MessageMention = MessageAuthor;

/**
 * A Mention of many Members at once: every member of the Channel (`@channel` or
 * `@everyone`), or those who had Confab open when it was sent (`@here`).
 */
export type ChannelMention = "channel" | "here";

/**
 * Canonical Message DTO, used for root Messages and Replies. Root Messages
 * (`rootMessageId: null`) carry their derived `thread` metadata; Replies carry
 * `rootMessageId` pointing at the root in the same Conversation and
 * `thread: null`. `editedAt` is set when an author edits the Message (edits
 * overwrite `body`, reconcile `mentions`, keep no revision history, and leave
 * `createdAt`, `id`, `sequence`, `author`, and the Thread relation unchanged).
 * `deletedAt` is set on a Tombstone: the Message stays in place with its
 * identity, sequence, and Thread relation, but its `body` is cleared to the
 * empty string and it is inert for edits, Replies, Reactions, Attachments,
 * and Mentions.
 * A Message may be Attachment-only (`body: ""` with `attachments.length >= 1`);
 * an empty body never carries Mentions.
 * Tombstones expose `attachments: []`, `reactions: []`, and `mentions: []`.
 *
 * `mentions` are the structured direct Mentions resolved from the Message body
 * for active Members with access to the Conversation, ordered by Handle
 * ascending; each entry is an email-free `MessageMention` (ID, Handle, display
 * name, derived Avatar). Editing a Message reconciles the list; deleting a
 * Message removes it. Clients render mention chips from this structured data,
 * not from raw body text, so unresolved handles stay plain text.
 *
 * `reactions` is the Message's derived Reaction summary for the requesting
 * Member: groups ordered by count descending then Unicode code-point order,
 * reactors ordered by reaction creation time then User ID, and never
 * email-bearing. Tombstones always carry `reactions: []`. `reactionsVersion`
 * is the Message's monotonic Reaction revision, incremented in the same DO
 * transaction as every Reaction addition or removal (starting at 0 and left
 * unchanged when a Message becomes a Tombstone); clients use it to order
 * Reaction snapshots and realtime events so a stale fetch or late event can
 * never regress a newer Reaction summary.
 *
 * `threadParticipant` and `unreadReplyCount` are viewer-specific Thread fields
 * computed for the requesting Member without changing the shared versioned
 * `thread` summary: on root Messages, `threadParticipant` says whether the
 * viewer participates in the root's Thread and `unreadReplyCount` counts
 * non-Tombstone Replies by others after the viewer's Thread read position
 * (0 for non-participants). Both are always `false`/`0` on Replies, whose
 * parent Thread state is carried by `ThreadResponse.threadState`; they are
 * recomputed per receiving Member for realtime events, just like Reactions.
 */
/** What the web page behind a Message's first link says about itself. Has a title, a picture, or both. */
export interface LinkPreview {
  id: string;
  /** The link as the Message has it. */
  url: string;
  title: string | null;
  description: string | null;
  /** The size of the picture in pixels, or null when there is none (`linkPreviewPicturePath`). */
  picture: { width: number; height: number } | null;
}

export interface Message {
  id: string;
  conversationId: string;
  sequence: number;
  author: MessageAuthor;
  body: string;
  /** Attached files in display order; empty for text-only Messages and Tombstones. */
  attachments: Attachment[];
  /** Structured direct Mentions resolved from the body; `[]` on a Tombstone. */
  mentions: MessageMention[];
  /**
   * The Channel-wide Mention this Message alerted people with, or null. Always
   * null on a Tombstone, on a Reply, in a DM, and when it alerted nobody. It
   * does not say who was alerted.
   */
  channelMention: ChannelMention | null;
  clientMessageId: string;
  rootMessageId: string | null;
  /** Derived Thread metadata for root Messages; null for Replies. */
  thread: ThreadSummary | null;
  /** Derived Reaction summary for the requesting Member; `[]` on a Tombstone. */
  reactions: ReactionSummary[];
  /** Monotonic Reaction revision used to order snapshots and events. */
  reactionsVersion: number;
  /** Arrives some time after the Message. Null while there is none, once its author removed it, and on a Tombstone. */
  linkPreview: LinkPreview | null;
  /** Counts the changes of `linkPreview`, to order snapshots and events. */
  linkPreviewVersion: number;
  /** Only on a live root Message with a Poll. Its text is the question. */
  poll?: Poll;
  /**
   * True when this is a root Message and the requesting Member participates in
   * its Thread (root author, Reply author, or mentioned Member); always false
   * for Replies.
   */
  threadParticipant: boolean;
  /**
   * Unread non-Tombstone Reply count for this root's Thread when the requesting
   * Member participates; 0 for non-participants and Replies.
   */
  unreadReplyCount: number;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

/**
 * Response of GET /api/conversations/:conversationId/messages: root Messages
 * newest-first, supporting bidirectional pagination (`before`, `after`, and
 * `around`). `nextBeforeCursor` (mirrored as `nextCursor` for backward
 * compatibility) is passed as `?before=` for the next older page (null when
 * `hasOlder` is false). `nextAfterCursor` is passed as `?after=` for the next
 * newer page (null when `hasNewer` is false). `latestSequence` is the
 * Conversation's per-Conversation sequence counter at the time of the
 * response; because Replies consume that sequence, clients use it to detect
 * missed events without assuming root sequences are contiguous.
 */
export interface MessageListResponse {
  messages: Message[];
  nextCursor: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  nextBeforeCursor: string | null;
  nextAfterCursor: string | null;
  latestSequence: number;
}

/** Response of POST /api/conversations/:conversationId/messages: the canonical Message. */
export interface SendMessageResponse {
  message: Message;
}

/** The most Messages on one Member's Later list, counting the ones they can't open now. */
export const MAX_LATER_ENTRIES = 500;

/** A time at which Confab alerts the Member about a Message on their Later list. */
export interface Reminder {
  at: string;
  /** Its time came, and the Member has not finished the entry or set a new time. */
  due: boolean;
}

/**
 * One Message on the acting Member's private Later list. It has nothing of its
 * own but when it was saved and its Reminder: `message` is the Message as it is now.
 */
export interface LaterEntry {
  savedAt: string;
  reminder: Reminder | null;
  conversation: MentionConversationContext;
  thread: SearchThreadContext | null;
  message: Message;
}

/**
 * One Thread in the Threads view. `root` is a Tombstone when it was deleted; its
 * `thread` has the number of Replies, and its `unreadReplyCount` the unread ones.
 */
export interface ThreadListItem {
  conversation: MentionConversationContext;
  root: Message;
  newestReply: Message;
  firstUnreadReplyId: string | null;
}

/**
 * Response of GET /api/threads: the Threads that the Member takes part in and
 * can open now, the one with the newest live Reply first. `nextCursor` goes back
 * as `?before=` for the next page.
 */
export interface ThreadListResponse {
  threads: ThreadListItem[];
  nextCursor: string | null;
}

/**
 * Response of GET /api/later: the entries whose Messages the Member can open
 * now: the due ones first, latest Reminder first, then the others, newest
 * first. `nextCursor` goes back as `?before=` for the next page.
 */
export interface LaterListResponse {
  entries: LaterEntry[];
  nextCursor: string | null;
}

/** Response of GET /api/later/ids: the Messages on the list that the Member can open now. */
export interface LaterIdsResponse {
  messageIds: string[];
  /** The Reminders among them, each by its Message. */
  reminders: Array<Reminder & { messageId: string }>;
}

/** Response of PUT /api/later/:messageId. An entry that was there keeps its `savedAt`. */
export interface SaveForLaterResponse {
  messageId: string;
  savedAt: string;
  reminder: Reminder | null;
}

/** Response of DELETE /api/later/:messageId, whether or not the Message was on the list. */
export interface RemoveFromLaterResponse {
  messageId: string;
}

/** The most Messages that one Member can have scheduled, counting the ones that could not be sent. */
export const MAX_SCHEDULED_MESSAGES = 100;

/**
 * Why a Scheduled message was not sent at its time: its author can't open the
 * Conversation any more, the Channel is archived, nobody else is left in the DM,
 * the Thread's first Message was deleted, or something went wrong.
 */
export type ScheduledMessageFailure =
  | "no_access"
  | "archived"
  | "no_recipient"
  | "thread_deleted"
  | "failed";

/** A Message that its author wrote to be sent at a set time. Only they can see it. */
export interface ScheduledMessage {
  id: string;
  /** Null while the author can't open it. Nothing else is said about it then. */
  conversation: MentionConversationContext | null;
  /** For a Reply, the Thread it goes to. */
  thread: SearchThreadContext | null;
  body: string;
  sendAt: string;
  createdAt: string;
  /** Null while it waits for its time. */
  failure: ScheduledMessageFailure | null;
}

/** Response of GET /api/scheduled-messages: the failed ones first, then the next to be sent. */
export interface ScheduledMessageListResponse {
  scheduledMessages: ScheduledMessage[];
}

/** Response of GET /api/scheduled-messages/counts. */
export interface ScheduledMessageCounts {
  waiting: number;
  failed: number;
}

/** Response of POST /api/scheduled-messages and PATCH /api/scheduled-messages/:scheduledMessageId. */
export interface ScheduledMessageResponse {
  scheduledMessage: ScheduledMessage;
}

/** Response of DELETE /api/scheduled-messages/:scheduledMessageId. */
export interface CancelScheduledMessageResponse {
  id: string;
}

/** Response of POST /api/scheduled-messages/:scheduledMessageId/send. */
export interface SendScheduledMessageResponse {
  message: Message;
}

/** Maximum number of pinned Messages allowed in a single Conversation. */
export const MAX_PINS_PER_CONVERSATION = 25;

/**
 * One pinned Message inside a Conversation. `message` is the canonical
 * viewer-specific Message DTO (always live; Tombstones are auto-unpinned),
 * `pinnedBy` is an email-free author/directory reference, `pinnedAt` is the
 * ISO timestamp when the Pin was created, and `rootSequence` is the parent
 * Thread root's Conversation sequence for a pinned Reply (null for roots) so
 * click-to-jump can build `?message=<rootSeq>&thread=<rootId>&reply=<replyId>`.
 */
export interface ConversationPin {
  message: Message;
  pinnedBy: MessageAuthor;
  pinnedAt: string;
  rootSequence: number | null;
}

/** Response of GET /api/conversations/:conversationId/pins (newest-pinned-first). */
export interface ConversationPinsResponse {
  pins: ConversationPin[];
}

/** Response of POST /api/conversations/:conversationId/pins (201 created, 200 idempotent). */
export interface PinMessageResponse {
  pin: ConversationPin;
  pinCount: number;
}

/** Response of DELETE /api/conversations/:conversationId/pins/:messageId (200 idempotent). */
export interface UnpinMessageResponse {
  removed: boolean;
  messageId: string;
  pinCount: number;
}

/** Response of PUT /api/messages/:messageId/poll/vote and POST /api/messages/:messageId/poll/close. */
export interface PollChangeResponse {
  message: Message;
}

/**
 * Response of POST /api/messages/:messageId/reactions and
 * DELETE /api/messages/:messageId/reactions/:emoji: the canonical Message whose
 * `reactions` field is the acting Member's updated Reaction summary. Both are
 * idempotent and always return `200`; a no-op emits no realtime event.
 */
export interface ReactionMutationResponse {
  message: Message;
}

/**
 * Response of PATCH /api/messages/:messageId (the canonical edited Message,
 * with `editedAt` set) and DELETE /api/messages/:messageId (the canonical
 * content-free Tombstone, with `body: ""` and `deletedAt` set). Edits keep no
 * revision history; deletion clears the body and relation rows in place.
 * `rootThread` is the root's current Thread summary for an edited or deleted
 * Reply (after the deletion, so counts and last-reply metadata can decrease)
 * and null for root Messages, whose own summary is on `message.thread`.
 */
export interface MessageMutationResponse {
  message: Message;
  rootThread: ThreadSummary | null;
}

/**
 * Response of GET /api/conversations/:conversationId/threads/:rootMessageId:
 * the root Message (with its derived Thread metadata), one page of its Replies
 * newest-first by Conversation sequence (the UI reverses pages for
 * chronological display), `nextCursor` for older Replies (or null), the total
 * `replyCount`, and the Conversation's `latestSequence` snapshot.
 * `threadState` carries the requesting Member's viewer-specific Thread read
 * state (participation, read position, unread Reply count). The root Message
 * repeats `threadParticipant`/`unreadReplyCount`; the shared versioned
 * `root.thread` summary is unaffected by read state.
 */
export interface ThreadResponse {
  root: Message;
  replies: Message[];
  nextCursor: string | null;
  replyCount: number;
  latestSequence: number;
  threadState: ThreadReadState;
}

/**
 * Conversation context attached to one Mentions-view item. Channel entries
 * carry the joined Channel's summary (`joined` is always true) and `dm: null`;
 * DM entries carry `channel: null` and the other people in it,
 * email-free. Inaccessible Conversations never appear as Mention items.
 */
export interface MentionConversationContext {
  id: string;
  kind: ConversationKind;
  channel: ChannelSummary | null;
  dm: DirectMessageSummary | null;
}

/**
 * Thread context for a Reply Mention: the root Message's ID, email-free author,
 * a single-line plain-text excerpt of the root body (empty for a Tombstoned or
 * Attachment-only root), and whether the root is a Tombstone. Root Mentions
 * carry `thread: null`.
 */
export interface MentionThreadContext {
  rootMessageId: string;
  rootAuthor: MessageAuthor;
  rootExcerpt: string;
  rootDeleted: boolean;
}

/**
 * One direct Mention of the acting Member in GET /api/mentions. `message` is
 * the canonical viewer-specific Message DTO (with its `mentions`, attachments,
 * reactions, Thread metadata, and Tombstone state as applicable). Tombstoned
 * Messages and deleted Mentions never appear. `mentionedAt` is when the Mention
 * row was written (the Message send or the edit that added the Mention), and
 * items are ordered newest-first by `(mentionedAt, messageId)`.
 *
 * `unread` is derived from read positions: a root Mention is unread while its
 * Message is after the member's Conversation read position; a Reply Mention is
 * unread while its Message is after the member's Thread read position for that
 * root. Reading the Conversation clears only root Mentions, and reading the
 * Thread clears only Reply Mentions.
 */
export interface MentionItem {
  messageId: string;
  mentionedAt: string;
  unread: boolean;
  conversation: MentionConversationContext;
  thread: MentionThreadContext | null;
  message: Message;
}

/**
 * Response of GET /api/mentions: the acting Member's direct Mentions
 * newest-first, one page at a time. `nextCursor` is an opaque cursor passed
 * back as `?before=` for the next older page (null when the oldest Mention has
 * been reached). Pages default to 50 items and cap at 100.
 */
export interface MentionListResponse {
  mentions: MentionItem[];
  nextCursor: string | null;
}

/** Plain-text UTF-16 range `[start, end)` highlighting a Search match (never HTML). */
export interface SearchHighlightRange {
  start: number;
  end: number;
}

/** Matched Attachment filename and highlight ranges within `filename`. */
export interface SearchAttachmentHighlight {
  attachmentId: string;
  filename: string;
  ranges: SearchHighlightRange[];
}

/**
 * Plain-text match highlight metadata returned on each Search result so the
 * frontend highlights matches via React text nodes without raw HTML.
 */
export interface SearchMatchHighlights {
  attachments: SearchAttachmentHighlight[];
}

/**
 * Thread context for a Reply Search result: extends `MentionThreadContext`
 * with `rootSequence` so links can target `?message=<rootSeq>&thread=<rootId>&reply=<replyId>`.
 */
export interface SearchThreadContext extends MentionThreadContext {
  rootSequence: number;
}

/**
 * One matching Message returned by `GET /api/search`. `message` is the
 * canonical viewer-specific Message DTO; `conversation` carries the joined
 * Channel summary or the other people in the DM, email-free; `thread` carries parent Thread
 * context for Replies (or `null` for roots); `highlights` carries plain-text
 * match ranges for body and Attachment filenames.
 */
export interface SearchResultItem {
  messageId: string;
  conversation: MentionConversationContext;
  thread: SearchThreadContext | null;
  message: Message;
  highlights: SearchMatchHighlights;
}

/**
 * Response of `GET /api/search`: newest-first matching live Messages across
 * Conversations the acting Member currently belongs to, cursor-paged by
 * `(createdAt, messageId)`.
 */
export interface SearchResponse {
  query: string;
  results: SearchResultItem[];
  nextCursor: string | null;
}

/**
 * Response of POST /api/conversations/:conversationId/threads/:rootMessageId/replies:
 * the canonical Reply and the root's current Thread summary. A new Reply is
 * `201`; a compatible idempotent retry returns the original Reply with `200`.
 */
export interface SendReplyResponse {
  message: Message;
  thread: ThreadSummary;
}

/**
 * Response of POST /api/dm/:recipientUserId/messages and POST
 * /api/group-dms/messages: the DM's Conversation
 * summary (from the acting Member's perspective) and the canonical Message.
 * A first send creates the DM with its fixed participants and its first Message
 * atomically; a retry with a compatible key and payload returns the original
 * Message and Conversation.
 */
export interface SendDirectMessageResponse {
  conversation: ConversationSummary;
  message: Message;
}

export interface Capabilities {
  manageWorkspace: boolean;
  manageInvites: boolean;
  manageMembers: boolean;
  moderatePublicChannels: boolean;
  createChannels: boolean;
  joinPublicChannels: boolean;
  startDirectMessages: boolean;
  manageOwnProfile: boolean;
}

/**
 * Response of GET /api/auth/me and POST /api/setup (and every other response
 * that starts a session).
 */
export interface AuthSessionResponse {
  user: PublicUser;
  membership: MembershipSummary;
  workspace: WorkspaceSummary;
  generalChannel: ChannelSummary;
  capabilities: Capabilities;
  /**
   * Whether this deployment can send email (`SMTP_HOST` and `MAIL_FROM` are
   * set). Only the boolean is exposed: the host, username, and sender address
   * are never part of any response.
   */
  emailEnabled: boolean;
  /**
   * The pending reset link an Admin made for this Member. Only in GET
   * /api/auth/me, so that opening Confab needs no request of its own for it.
   */
  adminReset?: AdminResetNotice | null;
}

export interface SetupStatusResponse {
  setupRequired: boolean;
  /**
   * Whether this deployment can send email. The sign-in page shows "Forgot
   * password?" only when it can. One boolean, the same fact the page's own
   * link would reveal; the host, username, and sender address are never part
   * of any response.
   */
  emailEnabled: boolean;
}

/**
 * Response of GET /api/opening: everything the first screen needs, so that
 * opening Confab waits for one answer. Each part is the whole body of the route
 * it saves a request to, under that route's access rules.
 */
export interface OpeningResponse extends SetupStatusResponse {
  /** Null for anyone without an active session. */
  opened: OpenedConfab | null;
}

export interface OpenedConfab {
  /**
   * The moment of this answer, for the server only. The first WebSocket hands it
   * back (`/ws?opened=`), and learns whether anything changed in between.
   */
  mark: string;
  /** False when the Member chose at sign-in that this device keeps no Device copy. */
  keepsDeviceCopy: boolean;
  session: AuthSessionResponse;
  twoFactor: TwoFactorState;
  conversations: ConversationListResponse;
  /** For the marks on Messages and the Message menu. */
  laterIds: LaterIdsResponse;
  /** For the count in the sidebar. */
  scheduledMessageCounts: ScheduledMessageCounts;
  /** For the emoji beside names. */
  customStatuses: CustomStatusListResponse;
  /** The signed-in Member's own Quiet hours and Pause. */
  alertSettings: AlertSettingsResponse;
  customEmoji: CustomEmojiListResponse;
  /** Only for the address of a Channel that the Member is not in, which has to be looked up. */
  channels: ChannelDirectoryResponse | null;
  /** The addressed Conversation; null when there is none that the Member is in. */
  conversation: OpenedConversation | null;
}

export interface OpenedConversation {
  id: string;
  /** Null when the address shows the Channel's Projects, Whiteboards, or Notes instead. */
  messages: MessageListResponse | null;
  /** The Channel's members, or for a DM the Workspace's: whom its composer may suggest comes from there. */
  members: ChannelMemberListResponse | MemberDirectoryResponse;
  pins: ConversationPinsResponse;
  /** The addressed Thread; null when there is none. */
  thread: ThreadResponse | null;
}

/** Response of POST /api/password-resets/request, identical for every address and every outcome. */
export interface PasswordResetRequestResponse {
  accepted: true;
}

export interface LogoutResponse {
  loggedOut: true;
}

/** One of the signed-in Member's own sessions, as "Where you're signed in" lists it. */
export interface SignedInDevice {
  id: string;
  /** Browser name, or null when Confab did not recognize it. */
  browser: string | null;
  /** System name, or null when Confab did not recognize it. */
  system: string | null;
  createdAt: string;
  /** At most an hour behind the actual last use. */
  lastUsedAt: string;
  /** Whether this is the session that asked. */
  current: boolean;
}

export interface SignedInDevicesResponse {
  sessions: SignedInDevice[];
}

export interface EndSessionResponse {
  ended: true;
}

export interface PasswordChangeResponse {
  passwordChanged: true;
}

/** Admin-visible actor reference attached to Invite and password-reset metadata. */
export interface AdminActor {
  id: string;
  handle: string;
  displayName: string;
}

/**
 * Invite metadata returned to Admins. Never includes raw invite tokens or
 * token hashes; the one-time invite URL is only returned by creation.
 */
export interface InviteSummary {
  id: string;
  email: string;
  status: InviteStatus;
  createdBy: AdminActor;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: AdminActor | null;
  revokedAt: string | null;
}

/** Response of GET /api/admin/invites. */
export interface InviteListResponse {
  invites: InviteSummary[];
}

/**
 * Why an email Confab tried to send was not delivered, in terms an operator can
 * act on. Derived from the mail module's `SendResult`; never carries server
 * text, which could name an account or a credential.
 */
export type EmailFailureReason =
  /** The server refused the username and password, or offers no login Confab supports. */
  | "auth_failed"
  /** TLS was required and could not be established. Nothing was sent. */
  | "tls_failed"
  /** No connection: refused, unknown host, or a blocked address. */
  | "unreachable"
  /** The server stopped answering. */
  | "timeout"
  /** The server refused the recipient address for good (a `5xx` reply). */
  | "recipient_rejected"
  /** The server refused the sender, the message, or the connection itself for good (a `5xx` reply). */
  | "server_rejected"
  /** The server answered a step with a temporary `4xx` refusal and asked to try again later. */
  | "temporary_failure"
  /** The server hung up or sent something that is not SMTP. */
  | "protocol_error"
  /** The message was refused before any connection was made. */
  | "invalid_message"
  /** Confab is already sending as many emails as it allows at once. Nothing was sent. */
  | "busy"
  /** Something unexpected went wrong inside Confab. */
  | "internal_error";

/** What happened when an Admin action tried to send an email. */
export type EmailDelivery =
  /** Email is off in this deployment, so nothing was sent. */
  | { status: "not_configured" }
  /** The mail server accepted the message for delivery. This is not proof it reached the inbox. */
  | { status: "sent" }
  | { status: "failed"; reason: EmailFailureReason };

/**
 * Response of POST /api/admin/invites; the only response that carries a raw
 * invite token. The invite exists whatever `delivery` says: a failed send never
 * rolls it back, and the Admin can still share `inviteUrl` by hand.
 */
export interface CreateInviteResponse {
  invite: InviteSummary;
  inviteUrl: string;
  delivery: EmailDelivery;
}

/**
 * Response of POST /api/admin/invites/:inviteId/resend. The previous pending
 * invite is revoked in the same transaction that creates `invite`, so its link
 * stops working at once.
 */
export interface ResendInviteResponse {
  invite: InviteSummary;
  revokedInvite: InviteSummary;
  inviteUrl: string;
  delivery: EmailDelivery;
}

/** Response of POST /api/admin/email/test. The message goes only to the signed-in Admin's own address. */
export interface SendTestEmailResponse {
  recipient: string;
  delivery: EmailDelivery;
}

/** Response of DELETE /api/admin/invites/:inviteId. */
export interface RevokeInviteResponse {
  invite: InviteSummary;
}

/** Response of POST /api/invites/inspect for a valid pending invite. */
export interface InviteInspectResponse {
  valid: true;
  email: string;
  workspaceName: string;
  expiresAt: string;
}

/**
 * Active Member entry returned by GET /api/members for pickers. Deliberately
 * carries no email: picker data is display name, Handle, and derived Avatar
 * only, and never exposes a browsable directory of profiles.
 */
export interface MemberDirectoryEntry {
  id: string;
  handle: string;
  displayName: string;
  avatar: Avatar;
  /** What a bot reads. Only in a Channel's list of members, and only for bots. */
  botReads?: BotReads;
}

/** The time each day when Confab doesn't alert a Member. */
export interface QuietHours {
  /** Times of day as "HH:MM". An end before the start is on the next day. */
  start: string;
  end: string;
  /** The days they start on, 0 for Sunday, in ascending order. */
  days: number[];
  /** An IANA name, such as "Europe/Paris". */
  timeZone: string;
}

/** When Confab doesn't alert the signed-in Member. Nobody else may see it. */
export interface AlertSettings {
  quietHours: QuietHours | null;
  /** The end of a Pause. One in the past counts for nothing. */
  pausedUntil: string | null;
  /** Until then Quiet hours don't count, because the Member turned alerts on during them. */
  alertsOnUntil: string | null;
}

/** Response of the routes that change them. */
export interface AlertSettingsResponse {
  alertSettings: AlertSettings;
}

/** What a Member says they are up to. It has an emoji, a text, or both (`shared/custom-status.ts`). */
export interface CustomStatus {
  emoji: string | null;
  /** One line of plain text; empty without one. */
  text: string;
  /** When it ends by itself; null for never. */
  endsAt: string | null;
}

/** Response of GET /api/custom-statuses: everyone's in the Workspace, without the ended ones. */
export interface CustomStatusListResponse {
  customStatuses: Array<{ userId: string; customStatus: CustomStatus }>;
}

/** Response of PUT and DELETE /api/auth/me/custom-status. */
export interface CustomStatusResponse {
  customStatus: CustomStatus | null;
}

/** A small picture that everyone in the Workspace can use by its name (`shared/custom-emoji.ts`). */
export interface CustomEmoji {
  id: string;
  /** Without colons. Never changes. */
  name: string;
  /** Also someone whose Membership has ended. */
  addedBy: { id: string; displayName: string };
}

/** Response of GET /api/custom-emoji: all in the Workspace, by name. */
export interface CustomEmojiListResponse {
  customEmoji: CustomEmoji[];
}

/** Response of DELETE /api/custom-emoji/:emojiId. */
export interface RemoveCustomEmojiResponse {
  removedId: string;
}

/** Response of POST /api/custom-emoji. */
export interface CustomEmojiResponse {
  customEmoji: CustomEmoji;
}

/** Response of GET /api/members: active Members only, never emails. */
export interface MemberDirectoryResponse {
  members: MemberDirectoryEntry[];
}

/**
 * Response of GET /api/channels/:channelId/members: the Channel's active
 * Members, using the same email-free entry shape as the Member picker.
 */
export interface ChannelMemberListResponse {
  members: MemberDirectoryEntry[];
}

/** Response of POST /api/channels/:channelId/members. */
export interface AddChannelMemberResponse {
  member: MemberDirectoryEntry;
}

/** Response of DELETE /api/channels/:channelId/members/:userId. */
export interface RemoveChannelMemberResponse {
  /** True when a membership row was removed; false when the Member was already absent. */
  removed: boolean;
}

/**
 * Password-reset link metadata. Never includes raw reset tokens or token
 * hashes; only creation returns the one-time URL, and only with email off. Status is
 * derived from the timestamps.
 */
export interface PasswordResetSummary {
  id: string;
  userId: string;
  status: PasswordResetStatus;
  createdBy: AdminActor;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

/**
 * Admin member-management view of one User and Membership. This is the only
 * email-bearing member surface and is served only to active Admins.
 */
export interface MemberSummary {
  id: string;
  email: string;
  handle: string;
  displayName: string;
  avatar: Avatar;
  role: Role;
  status: MembershipStatus;
  /** When the User was created. */
  createdAt: string;
  /** When the Membership joined the Workspace. */
  joinedAt: string;
  /** When the Membership was last updated (role or status change). */
  updatedAt: string;
  /** Latest password-reset link metadata for this Member, or null. */
  passwordReset: PasswordResetSummary | null;
  /**
   * Latest link an Admin issued for this Member, or null. Shown beside
   * `passwordReset` when a later self-service request, which never revokes an
   * Admin-issued link, would otherwise hide a pending one.
   */
  adminIssuedReset: PasswordResetSummary | null;
}

/** Response of GET /api/admin/members. */
export interface AdminMemberListResponse {
  members: MemberSummary[];
}

/** Response of PATCH /api/admin/members/:userId. */
export interface UpdateMemberResponse {
  member: MemberSummary;
}

/**
 * Response of POST /api/admin/members/:userId/password-resets. With email on the
 * link goes only to the Member's address, so `resetUrl` is null whether or not
 * the send worked. With email off `resetUrl` carries it, for the Admin to pass on.
 */
export interface CreatePasswordResetResponse {
  reset: PasswordResetSummary;
  resetUrl: string | null;
  delivery: EmailDelivery;
}

/** Response of DELETE /api/admin/members/:userId/password-resets/:resetId. */
export interface CancelPasswordResetResponse {
  member: MemberSummary;
}

/** The pending reset link an Admin made for the signed-in Member, as their warning shows it. */
export interface AdminResetNotice {
  id: string;
  createdBy: AdminActor;
  createdAt: string;
  expiresAt: string;
}

/** Response of GET /api/auth/me/admin-reset. */
export interface AdminResetNoticeResponse {
  reset: AdminResetNotice | null;
}

/** Response of DELETE /api/auth/me/admin-reset/:resetId. */
export interface CancelAdminResetResponse {
  cancelled: true;
}

/** Response of POST /api/password-resets/inspect for a valid pending reset link. */
export interface PasswordResetInspectResponse {
  valid: true;
  email: string;
  workspaceName: string;
  expiresAt: string;
}

/** Response of POST /api/password-resets/accept. */
export interface PasswordResetAcceptResponse {
  passwordReset: true;
}

/** Response of GET /api/workspace. */
export interface WorkspaceResponse {
  workspace: WorkspaceSummary;
}

/** Response of PATCH /api/workspace. */
export interface UpdateWorkspaceResponse {
  workspace: WorkspaceSummary;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** Per-field validation messages for 422 validation responses. */
    fields?: Record<string, string>;
  };
}

/** Effective capabilities derived from the acting Membership's role. */
export function deriveCapabilities(role: Role): Capabilities {
  const isAdmin = role === "admin";
  return {
    manageWorkspace: isAdmin,
    manageInvites: isAdmin,
    manageMembers: isAdmin,
    moderatePublicChannels: isAdmin,
    createChannels: true,
    joinPublicChannels: true,
    startDirectMessages: true,
    manageOwnProfile: true,
  };
}

/** The last status the host's backup script posted, and when the Worker got it. */
export interface BackupReport {
  receivedAt: string;
  status: BackupStatus;
}

/** Response of GET /api/admin/backup-status. `now` is the server's time, to measure ages from. */
export interface BackupStatusResponse {
  report: BackupReport | null;
  now: string;
}
