import { DurableObject } from "cloudflare:workers";

import {
  productionSharesOneClientIpKey,
  isBackupStatusTokenHashInvalid,
  readR2DeleteGraceSetting,
  resolveAttachmentCleanupSweepSeconds,
  resolveR2DeleteGraceSeconds,
  resolveAttachmentPendingTtlSeconds,
  resolveAttachmentQuotas,
  resolveSearchIndexRebuildUnitMessages,
  resolveAvatarPendingMaxCount,
  resolveAvatarPendingTtlSeconds,
  resolveRateLimit,
  resolveSetupUrl,
  resolveTurnOffTwoFactorHandle,
  type RateLimitConfig,
} from "./config";
import {
  addAttachmentPreview as addAttachmentPreviewInTransaction,
  beginAttachmentPreview as beginAttachmentPreviewInTransaction,
  createPendingAttachment as createPendingAttachmentInTransaction,
  discardPendingAttachment as discardPendingAttachmentInTransaction,
  expirePendingAttachments as expirePendingAttachmentsInTransaction,
  hasPendingAttachments as hasPendingAttachmentsInTransaction,
  markAttachmentStored as markAttachmentStoredInTransaction,
  resolveAttachmentDownload as resolveAttachmentDownloadInTransaction,
  type AddAttachmentPreviewInput,
  type AddAttachmentPreviewResult,
  type AttachmentPreviewUpload,
  type BeginAttachmentPreviewResult,
  type CreatePendingAttachmentInput,
  type CreatePendingAttachmentResult,
  type DiscardPendingAttachmentInput,
  type DiscardPendingAttachmentResult,
  type MarkAttachmentStoredInput,
  type MarkAttachmentStoredResult,
  type ResolveAttachmentDownloadInput,
  type ResolveAttachmentDownloadResult,
} from "./domain/attachments";
import {
  drainCleanupQueueBatch,
  measureWorkspaceStorage,
  nextCleanupDueAtMs,
  type CleanupQueueTable,
} from "./domain/local-r2";
import {
  deleteQueuedObjectKeys,
  probeAttachmentStorage,
} from "./storage/attachments";
import {
  beginAvatarUpload as beginAvatarUploadInTransaction,
  discardPendingAvatar as discardPendingAvatarInTransaction,
  expirePendingAvatars as expirePendingAvatarsInTransaction,
  hasPendingAvatarReservations as hasPendingAvatarReservationsInTransaction,
  removeUserAvatar as removeUserAvatarInTransaction,
  resolveAvatarDownload as resolveAvatarDownloadInTransaction,
  setUserAvatar as setUserAvatarInTransaction,
  type BeginAvatarUploadInput,
  type BeginAvatarUploadResult,
  type DiscardPendingAvatarInput,
  type DiscardPendingAvatarResult,
  type RemoveUserAvatarInput,
  type RemoveUserAvatarResult,
  type ResolveAvatarDownloadInput,
  type ResolveAvatarDownloadResult,
  type SetUserAvatarInput,
  type SetUserAvatarResult,
} from "./domain/avatars";
import {
  authenticateSession as readAuthenticatedSession,
  beginSignIn as evaluateSignInAttempt,
  beginPasswordChange as beginPasswordChangeInTransaction,
  completeSignIn as completeSignInInTransaction,
  completePasswordChange as completePasswordChangeInTransaction,
  hasPrunableSessions as hasPrunableSessionsInTransaction,
  nextActiveSessionExpiryMs as nextActiveSessionExpiryMsInTransaction,
  pruneSessions as pruneSessionsInTransaction,
  revokeSessionById as revokeSessionRecord,
  updateDisplayName as updateDisplayNameInTransaction,
  type AuthenticatedSession,
  type SessionIdentity,
  type SessionOwner,
  type BeginSignInInput,
  type BeginSignInResult,
  type BeginPasswordChangeInput,
  type BeginPasswordChangeResult,
  type CompleteSignInInput,
  type CompleteSignInResult,
  type CompletePasswordChangeInput,
  type CompletePasswordChangeResult,
  type UpdateDisplayNameInput,
  type UpdateDisplayNameResult,
} from "./domain/auth";
import {
  endOwnSession as endOwnSessionInTransaction,
  listOwnSessions as listOwnSessionsInTransaction,
  type EndOwnSessionInput,
  type EndOwnSessionResult,
  type ListOwnSessionsResult,
} from "./domain/sessions";
import {
  consumeRateLimit,
  hasRateLimitBuckets as hasRateLimitBucketsInTransaction,
  memberRateLimitBucket,
  messageSendRateLimitBucket,
  pruneExpiredRateLimitBuckets as pruneExpiredRateLimitBucketsInTransaction,
  type MemberRateLimitPolicyName,
} from "./domain/rate-limit";
import {
  beginSetupAttempt as evaluateSetupAttempt,
  clearSetupTokenIfPresent,
  completeSetup as completeSetupInTransaction,
  getSetupStatus as readSetupStatus,
  readSetupTokenHash,
  storeSetupToken,
  workspaceExists,
  type CompleteSetupInput,
  type CompleteSetupResult,
  type SetupAttemptInput,
  type SetupAttemptResult,
  type SetupStatus,
} from "./domain/setup";
import {
  authorizeTestEmail as authorizeTestEmailInTransaction,
  type AuthorizeTestEmailInput,
  type AuthorizeTestEmailResult,
} from "./domain/admin-email";
import {
  beginInviteAccept as beginInviteAcceptInTransaction,
  completeInviteAccept as completeInviteAcceptInTransaction,
  createInvite as createInviteInTransaction,
  inspectInvite as inspectInviteInTransaction,
  listInvites as listInvitesInTransaction,
  resendInvite as resendInviteInTransaction,
  revokeInvite as revokeInviteInTransaction,
  type BeginInviteAcceptInput,
  type BeginInviteAcceptResult,
  type CompleteInviteAcceptInput,
  type CompleteInviteAcceptResult,
  type CreateInviteInput,
  type CreateInviteResult,
  type InspectInviteInput,
  type InspectInviteResult,
  type ListInvitesInput,
  type ListInvitesResult,
  type ResendInviteInput,
  type ResendInviteResult,
  type RevokeInviteInput,
  type RevokeInviteResult,
} from "./domain/invites";
import type { SessionDevice } from "./auth/device";
import { toUserDirectoryIdentity } from "./auth/presentation";
import {
  addChannelMember as addChannelMemberInTransaction,
  createChannel as createChannelInTransaction,
  joinChannel as joinChannelInTransaction,
  leaveChannel as leaveChannelInTransaction,
  listChannelMembers as listChannelMembersInTransaction,
  listPublicChannels as listPublicChannelsInTransaction,
  removeChannelMember as removeChannelMemberInTransaction,
  renameChannel as renameChannelInTransaction,
  setChannelArchived as setChannelArchivedInTransaction,
  updateChannelTopic as updateChannelTopicInTransaction,
  type RenameChannelInput,
  type RenameChannelResult,
  type SetChannelArchivedInput,
  type SetChannelArchivedResult,
  type AddChannelMemberInput,
  type AddChannelMemberResult,
  type CreateChannelInput,
  type CreateChannelResult,
  type JoinChannelInput,
  type JoinChannelResult,
  type LeaveChannelInput,
  type LeaveChannelResult,
  type ListChannelMembersInput,
  type ListChannelMembersResult,
  type ListPublicChannelsInput,
  type ListPublicChannelsResult,
  type RemoveChannelMemberInput,
  type RemoveChannelMemberResult,
  type UpdateChannelTopicInput,
  type UpdateChannelTopicResult,
} from "./domain/channels";
import {
  listConversations as listConversationsInTransaction,
  setConversationFavorite as setConversationFavoriteInTransaction,
  setConversationNotificationPreference as setConversationNotificationPreferenceInTransaction,
  type ListConversationsInput,
  type ListConversationsResult,
  type SetConversationFavoriteInput,
  type SetConversationFavoriteResult,
  type SetConversationNotificationPreferenceInput,
  type SetConversationNotificationPreferenceResult,
} from "./domain/conversations";
import {
  markUnread as markUnreadInTransaction,
  type MarkUnreadInput,
  type MarkUnreadResult,
} from "./domain/mark-unread";
import {
  markConversationRead as markConversationReadInTransaction,
  markThreadRead as markThreadReadInTransaction,
  type MarkConversationReadInput,
  type MarkConversationReadResult,
  type MarkThreadReadInput,
  type MarkThreadReadResult,
} from "./domain/read-state";
import {
  listMentions as listMentionsInTransaction,
  type ListMentionsInput,
  type ListMentionsResult,
} from "./domain/mention-view";
import {
  listThreads as listThreadsInTransaction,
  type ListThreadsInput,
  type ListThreadsResult,
} from "./domain/thread-list";
import {
  listLater as listLaterInTransaction,
  listLaterIds as listLaterIdsInTransaction,
  removeFromLater as removeFromLaterInTransaction,
  saveForLater as saveForLaterInTransaction,
  type ListLaterIdsResult,
  type ListLaterInput,
  type ListLaterResult,
  type RemoveFromLaterInput,
  type RemoveFromLaterResult,
  type SaveForLaterInput,
  type SaveForLaterResult,
} from "./domain/later-list";
import {
  searchMessages as searchMessagesInTransaction,
  type SearchMessagesInput,
  type SearchMessagesResult,
} from "./domain/search";
import {
  deleteMessage as deleteMessageInTransaction,
  editMessage as editMessageInTransaction,
  listMessages as listMessagesInTransaction,
  sendMessage as sendMessageInTransaction,
  type DeleteMessageInput,
  type DeleteMessageResult,
  type EditMessageInput,
  type EditMessageResult,
  type ListMessagesInput,
  type ListMessagesResult,
  type SendMessageInput,
  type SendMessageResult,
} from "./domain/messages";
import {
  closePoll as closePollInTransaction,
  voteInPoll as voteInPollInTransaction,
  type PollChangeResult,
} from "./domain/poll-votes";
import {
  addReaction as addReactionInTransaction,
  removeReaction as removeReactionInTransaction,
  type AddReactionInput,
  type AddReactionResult,
  type RemoveReactionInput,
  type RemoveReactionResult,
} from "./domain/reactions";
import {
  listConversationPins as listConversationPinsInTransaction,
  pinMessage as pinMessageInTransaction,
  unpinMessage as unpinMessageInTransaction,
  type ListConversationPinsInput,
  type ListConversationPinsResult,
  type PinMessageInput,
  type PinMessageResult,
  type UnpinMessageInput,
  type UnpinMessageResult,
} from "./domain/pins";
import {
  changeChart as changeChartInTransaction,
  createProject as createProjectInTransaction,
  createTask as createTaskInTransaction,
  deleteProject as deleteProjectInTransaction,
  deleteTask as deleteTaskInTransaction,
  getProject as getProjectInTransaction,
  listProjects as listProjectsInTransaction,
  renameProject as renameProjectInTransaction,
  updateTask as updateTaskInTransaction,
  type ChangeChartInput,
  type ChangeChartResult,
  type CreateProjectInput,
  type CreateProjectResult,
  type CreateTaskDomainInput,
  type DeleteProjectResult,
  type DeleteTaskResult,
  type GetProjectResult,
  type ListProjectsInput,
  type ListProjectsResult,
  type ProjectRefInput,
  type RenameProjectInput,
  type RenameProjectResult,
  type TaskRefInput,
  type TaskWriteResult,
  type UpdateTaskDomainInput,
} from "./domain/projects";
import {
  forgetPushEndpoints as forgetPushEndpointsInTransaction,
  planMessagePush as planMessagePushInTransaction,
  readPushTarget,
  readVapidKeys,
  removePushSubscription as removePushSubscriptionInTransaction,
  savePushSubscription as savePushSubscriptionInTransaction,
  storeVapidKeys,
  type MessagePushPlan,
  type SavePushSubscriptionInput,
} from "./domain/push";
import {
  createNote as createNoteInTransaction,
  deleteNote as deleteNoteInTransaction,
  getNote as getNoteInTransaction,
  listNotes as listNotesInTransaction,
  renameNote as renameNoteInTransaction,
  saveNote as saveNoteInTransaction,
  type CreateNoteInput,
  type CreateNoteResult,
  type DeleteNoteResult,
  type GetNoteInput,
  type GetNoteResult,
  type ListNotesInput,
  type ListNotesResult,
  type NoteRefInput,
  type RenameNoteInput,
  type RenameNoteResult,
  type SaveNoteInput,
  type SaveNoteResult,
} from "./domain/notes";
import {
  openConfab as openConfabInTransaction,
  type OpenConfabInput,
  type OpenConfabResult,
} from "./domain/opening";
import {
  createWhiteboard as createWhiteboardInTransaction,
  deleteWhiteboard as deleteWhiteboardInTransaction,
  getWhiteboard as getWhiteboardInTransaction,
  listWhiteboards as listWhiteboardsInTransaction,
  renameWhiteboard as renameWhiteboardInTransaction,
  saveElements as saveElementsInTransaction,
  type CreateWhiteboardInput,
  type CreateWhiteboardResult,
  type DeleteWhiteboardResult,
  type GetWhiteboardInput,
  type GetWhiteboardResult,
  type ListWhiteboardsInput,
  type ListWhiteboardsResult,
  type RenameWhiteboardInput,
  type RenameWhiteboardResult,
  type SaveElementsInput,
  type SaveElementsResult,
  type WhiteboardRefInput,
} from "./domain/whiteboards";
import {
  sendDirectMessage as sendDirectMessageInTransaction,
  type SendDirectMessageInput,
  type SendDirectMessageResult,
} from "./domain/dms";
import {
  getThread as getThreadInTransaction,
  sendReply as sendReplyInTransaction,
  type GetThreadInput,
  type GetThreadResult,
  type SendReplyInput,
  type SendReplyResult,
} from "./domain/threads";
import {
  listAdminMembers as listAdminMembersInTransaction,
  listDirectoryMembers as listDirectoryMembersInTransaction,
  updateMember as updateMemberInTransaction,
  type ListAdminMembersInput,
  type ListAdminMembersResult,
  type ListDirectoryMembersInput,
  type ListDirectoryMembersResult,
  type UpdateMemberInput,
  type UpdateMemberResult,
} from "./domain/members";
import {
  getBackupReport as getBackupReportInTransaction,
  storeBackupStatus as storeBackupStatusInTransaction,
  throttleBackupStatusPost as throttleBackupStatusPostInTransaction,
  type GetBackupReportResult,
  type ThrottleBackupStatusInput,
} from "./domain/backup-status";
import type { BackupStatusPost } from "../shared/backup-status";
import type {
  AdminResetNotice,
  AlertSettings,
  CustomStatus,
  Reminder,
  ScheduledMessageCounts,
} from "../shared/api";
import { alertsOffUntil } from "../shared/quiet-hours";
import {
  changeAlertSettings as changeAlertSettingsInTransaction,
  readAlertSettings as readAlertSettingsInTransaction,
  type AlertSettingsChange,
  type ChangeAlertSettingsResult,
} from "./domain/alert-settings";
import {
  addLinkPreview as addLinkPreviewInTransaction,
  removeLinkPreview as removeLinkPreviewInTransaction,
  resolveLinkPreviewPicture as resolveLinkPreviewPictureInTransaction,
  wantsLinkPreview as wantsLinkPreviewInTransaction,
  type AddLinkPreviewInput,
  type AddLinkPreviewResult,
  type RemoveLinkPreviewResult,
  type ResolveLinkPreviewPictureResult,
  type WantsLinkPreviewInput,
} from "./domain/link-previews";
import { PREVIEW_PICTURE_MAX_BYTES } from "./link-preview/fetch";
import {
  addCustomEmoji as addCustomEmojiInTransaction,
  beginCustomEmojiUpload as beginCustomEmojiUploadInTransaction,
  listCustomEmoji as listCustomEmojiInTransaction,
  removeCustomEmoji as removeCustomEmojiInTransaction,
  resolveCustomEmojiPicture as resolveCustomEmojiPictureInTransaction,
  type AddCustomEmojiInput,
  type AddCustomEmojiResult,
  type BeginCustomEmojiUploadResult,
  type ListCustomEmojiResult,
  type RemoveCustomEmojiResult,
  type ResolveCustomEmojiPictureResult,
} from "./domain/custom-emoji";
import {
  clearCustomStatus as clearCustomStatusInTransaction,
  listCustomStatuses as listCustomStatusesInTransaction,
  setCustomStatus as setCustomStatusInTransaction,
  type ClearCustomStatusResult,
  type ListCustomStatusesResult,
  type SetCustomStatusResult,
} from "./domain/custom-status";
import type { TwoFactorState } from "../shared/two-factor";
import {
  beginPasswordResetAccept as beginPasswordResetAcceptInTransaction,
  cancelOwnAdminReset as cancelOwnAdminResetInTransaction,
  cancelPasswordReset as cancelPasswordResetInTransaction,
  checkPasswordResetRequest as checkPasswordResetRequestInTransaction,
  completePasswordResetAccept as completePasswordResetAcceptInTransaction,
  createPasswordReset as createPasswordResetInTransaction,
  inspectPasswordReset as inspectPasswordResetInTransaction,
  readAdminResetNotice as readAdminResetNoticeInTransaction,
  requestPasswordReset as requestPasswordResetInTransaction,
  throttlePasswordResetRequest as throttlePasswordResetRequestInTransaction,
  type BeginPasswordResetAcceptInput,
  type BeginPasswordResetAcceptResult,
  type CancelOwnAdminResetInput,
  type CancelOwnAdminResetResult,
  type CancelPasswordResetInput,
  type CancelPasswordResetResult,
  type CheckPasswordResetRequestInput,
  type CheckPasswordResetRequestResult,
  type CompletePasswordResetAcceptInput,
  type CompletePasswordResetAcceptResult,
  type CreatePasswordResetInput,
  type CreatePasswordResetResult,
  type InspectPasswordResetInput,
  type InspectPasswordResetResult,
  type RequestPasswordResetInput,
  type RequestPasswordResetResult,
  type ThrottlePasswordResetRequestInput,
  type ThrottlePasswordResetRequestResult,
} from "./domain/password-resets";
import {
  applyOperatorTurnOff,
  beginTwoFactorChange as beginTwoFactorChangeInTransaction,
  beginTwoFactorConfirm as beginTwoFactorConfirmInTransaction,
  confirmTwoFactor as confirmTwoFactorInTransaction,
  dismissTwoFactorNotices as dismissTwoFactorNoticesInTransaction,
  readTwoFactorState as readTwoFactorStateInTransaction,
  startTwoFactor as startTwoFactorInTransaction,
  turnOffTwoFactor as turnOffTwoFactorInTransaction,
  type BeginTwoFactorChangeResult,
  type BeginTwoFactorConfirmResult,
  type ConfirmTwoFactorInput,
  type ConfirmTwoFactorResult,
  type SecondStepProof,
  type StartTwoFactorResult,
  type TurnOffTwoFactorResult,
  type VerifiedPasswordInput,
} from "./domain/two-factor";
import {
  renameWorkspace as renameWorkspaceInTransaction,
  type RenameWorkspaceInput,
  type RenameWorkspaceResult,
} from "./domain/workspace";
import {
  computeNextMaintenanceAlarmAt,
  createWorkspaceTransactionRunner,
  ensureScheduledAlarm,
  type AuditLogEffect,
  type RealtimePublishEffect,
  type SocketCloseEffect,
  type WorkspacePostCommitEffects,
  type WorkspaceTransactionRunner,
} from "./do-effects";
import {
  reservePicture,
  type PictureReservationLimits,
  type ReservePictureResult,
} from "./domain/pictures";
import type { Env } from "./env";
import {
  logHealthCheckFailure,
  logSearchIndexRebuildFailed,
  logSearchIndexRebuildProgress,
  logSetupCompleted,
  logSetupRequired,
  logBackupStatusTokenInvalid,
  logOperatorTwoFactor,
  logR2DeleteGraceInvalid,
  logSharedClientIpKeyWarning,
  logStorageQuotaReached,
  type StorageQuotaReachedLogEvent,
  logUnsearchableMessages,
  logWorkspaceError,
  type WorkspaceErrorMessage,
  type WorkspaceNamedError,
} from "./logging";
import {
  countUnsearchableMessages,
  isSearchIndexRebuilding,
  rebuildSearchIndexUnit,
  searchIndexRebuildPosition,
} from "./domain/search-index";
import {
  assertMigration18Schema,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  planMigrations,
  SchemaMismatchError,
} from "./migrations";
import {
  acceptRealtimeUpgrade,
  closeSocketsForSession,
  closeSocketsForUser,
  closeUnauthorizedSockets,
  handleSocketDisconnected,
  publishChannelMembersUpdated,
  publishConversationUpdated,
  publishMessageCreated,
  publishMessageDeleted,
  publishMessageEdited,
  publishAdminResetUpdated,
  publishAlertSettingsUpdated,
  publishCustomEmojiEvent,
  publishLaterUpdated,
  publishScheduledMessagesUpdated,
  publishFavoriteUpdated,
  publishNotificationPreferenceUpdated,
  publishPinUpdated,
  publishChannelContentEvent,
  publishMessageRefreshed,
  publishReadStateUpdated,
  publishReplyCreated,
  publishTwoFactorUpdated,
  publishUserUpdated,
  readOnlineUserIds,
  recentChangesOf,
} from "./realtime/hub";
import { BotWaits } from "./bot-waits";
import { fireReminders, nextReminderAtMs } from "./domain/reminders";
import {
  cancelScheduledMessage as cancelScheduledMessageInTransaction,
  editScheduledMessage as editScheduledMessageInTransaction,
  failScheduledMessage,
  listDueScheduledMessages,
  listScheduledMessages as listScheduledMessagesInTransaction,
  nextScheduledMessageAtMs,
  readScheduledMessageCounts,
  scheduleMessage as scheduleMessageInTransaction,
  sendDueScheduledMessage,
  sendScheduledMessage as sendScheduledMessageInTransaction,
  type CancelScheduledMessageResult,
  type DeliveryContext,
  type DueScheduledMessage,
  type EditScheduledMessageInput,
  type EditScheduledMessageResult,
  type ListScheduledMessagesResult,
  type ScheduleMessageInput,
  type ScheduleMessageResult,
  type SendScheduledMessageResult,
} from "./domain/scheduled-messages";
import { previewLinkOf } from "./link-preview";
import { isPushEnabled, pushNewMessage, pushReminders } from "./push";
import {
  confirmBotUpdates as confirmBotUpdatesInTransaction,
  listBotReaders,
  readBotThread as readBotThreadInTransaction,
  readBotUpdates as readBotUpdatesInTransaction,
  type BotCursor,
  type ReadBotThreadResult,
  type ReadBotUpdatesResult,
} from "./domain/bot-reading";
import {
  addBotReaction as addBotReactionInTransaction,
  createBot as createBotInTransaction,
  listAllBots as listAllBotsInTransaction,
  listBotChannels as listBotChannelsInTransaction,
  listBots as listBotsInTransaction,
  removeBotReaction as removeBotReactionInTransaction,
  replaceBotKey as replaceBotKeyInTransaction,
  sendBotMessage as sendBotMessageInTransaction,
  sendBotReply as sendBotReplyInTransaction,
  setBotReads as setBotReadsInTransaction,
  stopBot as stopBotInTransaction,
  type BotKeyInput,
  type BotReactionInput,
  type CreateBotInput,
  type CreateBotResult,
  type ListBotChannelsResult,
  type ListBotsResult,
  type ReplaceBotKeyResult,
  type SendBotMessageInput,
  type SendBotMessageResult,
  type SendBotReplyResult,
  type SetBotReadsInput,
  type SetBotReadsResult,
  type StopBotInput,
  type StopBotResult,
} from "./domain/bots";
import {
  admitWebhookPost as admitWebhookPostInTransaction,
  createWebhook as createWebhookInTransaction,
  deleteWebhook as deleteWebhookInTransaction,
  listWebhooks as listWebhooksInTransaction,
  postWebhookMessage as postWebhookMessageInTransaction,
  replaceWebhookAddress as replaceWebhookAddressInTransaction,
  type AdmitWebhookPostInput,
  type AdmitWebhookPostResult,
  type CreateWebhookInput,
  type CreateWebhookResult,
  type ListWebhooksResult,
  type PostWebhookMessageInput,
  type PostWebhookMessageResult,
  type ReplaceWebhookAddressInput,
  type WriteWebhookResult,
} from "./domain/webhooks";
import {
  addSlackChannels,
  addSlackMessages,
  addSlackPeople,
  listSlackImports,
  publishSlackImport,
  removeSlackImport,
  startSlackImport,
  type AddSlackMessagesResult,
  type AddToSlackImportResult,
  type ListSlackImportsResult,
  type PublishSlackImportResult,
  type RemoveSlackImportResult,
  type SlackChannelChange,
  type SlackImportRef,
  type StartSlackImportResult,
} from "./domain/slack-import";
import type { ChannelRefInput, ContentRefInput, RateLimited } from "./domain/channel-content";
import { generateVapidKeys, type VapidKeys } from "./push/crypto";
import type { PushTarget } from "./push/send";
import { generateId, generateSetupToken, hashSetupToken } from "./security/tokens";
import { attachmentMaintenanceAt } from "../shared/attachments";
import {
  IMPORTED_PERSON_ID_PREFIX,
  type SlackChannel,
  type SlackMessage,
  type SlackPerson,
} from "../shared/slack-import";
import { REALTIME_CLOSE_REASONS, type ChannelContentEvent } from "../shared/realtime";

export interface WorkspaceHealth {
  /** The Workspace DO answered an RPC call. */
  workspace: boolean;
  /** The DO's SQLite store is readable and migrated to this build's schema. */
  storage: boolean;
  /** The local R2 `FILES` binding is reachable (non-mutating `head` probe). */
  files: boolean;
}

/** What `beginPushTest` allows: a send to the session's device, or why not. */
export type BeginPushTestResult =
  | { status: "ok"; keys: VapidKeys; target: PushTarget; alertsOff: boolean }
  | { status: "not_subscribed" }
  | { status: "rate_limited"; retryAfterSeconds: number };

const CREATE_SCHEMA_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

/**
 * Hash of the setup token this workerd process logged. Module scope outlives
 * an idle Durable Object eviction but not a process restart, so a re-created
 * DO keeps the logged token while a restart still rotates it.
 */
let loggedSetupTokenHash: string | null = null;

/** Whether this workerd process has logged the shared client IP key warning. */
let warnedSharedClientIpKey = false;

/** Whether this workerd process has said what it did about `TURN_OFF_TWO_FACTOR_FOR`. */
let loggedOperatorTwoFactor = false;

/**
 * Migration 18's search index rebuild runs one unit per maintenance alarm,
 * never at startup. SQLite writes made with no `await` between them commit
 * together (automatic write coalescing), so a `transactionSync` call is a
 * savepoint, not a commit: a unit commits when the alarm handler first awaits
 * or returns, and several units run in one synchronous stretch would commit,
 * or be lost, together. Each unit stops after the step that passes `unitMs`
 * of work, `unitBytes` of Message bodies and attached file names, or
 * `unitMessages` Messages (`SEARCH_INDEX_REBUILD_UNIT_MESSAGES` lowers it in tests), so
 * requests wait at most about one unit while the alarm rescheduled at once
 * runs the next. A failed unit is retried after `retryMs`, doubling up to
 * `maxRetryMs`. Progress is logged at most every `progressLogMs`.
 */
const SEARCH_INDEX_REBUILD = {
  unitMs: 25,
  unitBytes: 1024 * 1024,
  unitMessages: 10_000,
  retryMs: 1_000,
  maxRetryMs: 300_000,
  progressLogMs: 10_000,
} as const;

/** A counted attempt left a bucket behind, which the maintenance alarm has to prune. */
const PRUNE_RATE_LIMIT_BUCKETS: WorkspacePostCommitEffects = { maintenance: "ensure_alarm" };

/** Sends every member who may read the Conversation their own summary of it. */
function conversationUpdated(conversationId: string): RealtimePublishEffect {
  return { kind: "conversation.updated", conversationId };
}

/** A change to a Member's Later list is told to that Member's own sockets, and nobody else's. */
function laterEffects(
  { actingUserId, messageId }: { actingUserId: string; messageId: string },
  result: { status: string; changed?: boolean; reminder?: Reminder | null },
  saved: boolean,
): WorkspacePostCommitEffects {
  return result.changed === true
    ? {
        publishRealtime: [
          {
            kind: "later.updated",
            userId: actingUserId,
            change: { messageId, saved, reminder: result.reminder ?? null, alert: null },
          },
        ],
        ...PRUNE_RATE_LIMIT_BUCKETS,
      }
    : PRUNE_RATE_LIMIT_BUCKETS;
}

/** A change to a Member's Scheduled messages is told to that Member's own sockets, and nobody else's. */
function scheduledMessagesUpdated(
  userId: string,
  counts: ScheduledMessageCounts,
): RealtimePublishEffect {
  return { kind: "scheduled-messages.updated", userId, counts };
}

/** After a change to one: tells the Member's tabs, and sets the alarm for its time. */
function scheduledMessageEffects(
  userId: string,
  result: { status: string; counts?: ScheduledMessageCounts },
): WorkspacePostCommitEffects {
  return result.counts === undefined
    ? PRUNE_RATE_LIMIT_BUCKETS
    : {
        publishRealtime: [scheduledMessagesUpdated(userId, result.counts)],
        maintenance: "ensure_alarm",
      };
}

/**
 * What a Scheduled message that was sent changes: a new Message, like any other. Its author
 * may not have seen the newest Replies of the Thread, so their tabs hear what is unread.
 */
function scheduledMessageSent(
  sent: NonNullable<DueScheduledMessage["sent"]>,
): RealtimePublishEffect[] {
  if (sent.status !== "created") {
    return [];
  }
  return "thread" in sent
    ? [
        { kind: "reply.created", input: { message: sent.message, rootThread: sent.thread } },
        {
          kind: "read-state.updated",
          userId: sent.message.author.id,
          readState: { conversationReadState: null, threadReadState: sent.threadState },
        },
      ]
    : [{ kind: "message.created", input: { message: sent.message } }];
}

/** Tells every tab in the Workspace what a Member looks like now, Custom status included. */
function userUpdatedEffects({ user }: SessionIdentity): WorkspacePostCommitEffects {
  return {
    publishRealtime: [{ kind: "user.updated", user: toUserDirectoryIdentity(user) }],
    ...PRUNE_RATE_LIMIT_BUCKETS,
  };
}

/** Post-commit effects of one Member joining, leaving, being added to, or removed from a Channel. */
function channelMembershipEffects(
  channelId: string,
  affectedUserId: string,
): WorkspacePostCommitEffects {
  return {
    publishRealtime: [
      {
        kind: "conversation.updated",
        conversationId: channelId,
        affectedUserIds: [affectedUserId],
      },
      { kind: "channel-members.updated", channelId },
    ],
    maintenance: "ensure_alarm",
  };
}

/** A used recovery code is news for the Member's other devices. */
function botKeyEffects(
  result: CreateBotResult | ReplaceBotKeyResult,
  userId: string,
): WorkspacePostCommitEffects {
  return {
    publishRealtime:
      result.status === "ok" && result.usedRecoveryCode
        ? [{ kind: "two-factor.updated", userId }]
        : undefined,
    maintenance: "ensure_alarm",
  };
}

/** Post-commit effects of what a bot did with its key. A key that isn't one leaves no trace. */
function botEffects(
  status: string,
  ...publishRealtime: RealtimePublishEffect[]
): WorkspacePostCommitEffects | undefined {
  return status === "unknown_key" ? undefined : { publishRealtime, maintenance: "ensure_alarm" };
}

/** Post-commit effects of a change that the member lists of a bot's Channels show. */
function botMemberListEffects(
  result: SetBotReadsResult | StopBotResult,
): WorkspacePostCommitEffects {
  return {
    publishRealtime:
      result.status === "ok"
        ? result.changedChannelIds.map((channelId) => ({
            kind: "channel-members.updated" as const,
            channelId,
          }))
        : undefined,
    maintenance: "ensure_alarm",
  };
}

function pollEffects(result: PollChangeResult | RateLimited): WorkspacePostCommitEffects {
  return {
    ...(result.status === "ok" && result.changed
      ? {
          publishRealtime: [
            {
              kind: "poll.updated" as const,
              conversationId: result.message.conversationId,
              messageId: result.message.id,
            },
          ],
        }
      : {}),
    ...PRUNE_RATE_LIMIT_BUCKETS,
  };
}

function reactionEffects(
  result: AddReactionResult | RemoveReactionResult | { status: "unknown_key" },
): WorkspacePostCommitEffects | undefined {
  return botEffects(
    result.status,
    ...(result.status === "ok" && result.changed
      ? [
          {
            kind: "reaction.updated" as const,
            conversationId: result.message.conversationId,
            messageId: result.message.id,
          },
        ]
      : []),
  );
}

/** Post-commit effects of a write to Channel content, with an event for each thing it changed. */
function channelContentEffects(...events: ChannelContentEvent[]): WorkspacePostCommitEffects {
  return {
    publishRealtime: events.map((event) => ({ kind: "channel-content.updated", event })),
    maintenance: "ensure_alarm",
  };
}

/** Post-commit effects of a created or renamed Project, or of a change to its Charts. */
function projectSavedEffects(
  result: CreateProjectResult | RenameProjectResult | ChangeChartResult,
): WorkspacePostCommitEffects {
  if (result.status !== "ok") {
    return channelContentEffects();
  }
  const { project } = result;
  return channelContentEffects({
    type: "project.updated",
    payload: { conversationId: project.conversationId, projectId: project.id, project },
  });
}

/** Post-commit effects of a created, renamed, or written in Note. */
function noteSavedEffects(
  result: CreateNoteResult | RenameNoteResult | SaveNoteResult,
): WorkspacePostCommitEffects {
  if (result.status !== "ok") {
    return channelContentEffects();
  }
  const { item: note } = result;
  return channelContentEffects({
    type: "note.updated",
    payload: { conversationId: note.conversationId, noteId: note.id, note },
  });
}

/** Post-commit effects of a created, renamed, or drawn on Whiteboard. */
function whiteboardSavedEffects(
  result: CreateWhiteboardResult | RenameWhiteboardResult | SaveElementsResult,
): WorkspacePostCommitEffects {
  if (result.status !== "ok" || ("changed" in result && !result.changed)) {
    return channelContentEffects();
  }
  const { item: whiteboard } = result;
  return channelContentEffects({
    type: "whiteboard.updated",
    payload: {
      conversationId: whiteboard.conversationId,
      whiteboardId: whiteboard.id,
      whiteboard,
    },
  });
}

/** Post-commit effects of a created or changed Task, with any renumbered neighbors first. */
function taskSavedEffects(result: TaskWriteResult): WorkspacePostCommitEffects {
  if (result.status !== "ok") {
    return channelContentEffects();
  }
  const { project } = result;
  return channelContentEffects(
    ...[...result.renumbered, result.task].map((task) => ({
      type: "task.updated" as const,
      payload: {
        conversationId: project.conversationId,
        projectId: project.id,
        taskId: task.id,
        task,
        project,
      },
    })),
  );
}

/**
 * How the alarm handles Reminders: how many at a time, how early one may count
 * as due (an alarm can run a moment before its time, and workerd drops one that
 * is then set again for that time), and how long to wait after a failure.
 */
const REMINDERS = { batch: 50, earlyMs: 1_000, retryMs: 30_000 } as const;
/** The same for Scheduled messages, each of which is a whole Message to store and tell everyone about. */
const SCHEDULED_MESSAGES = { batch: 20, earlyMs: 1_000, retryMs: 30_000 } as const;

/**
 * The single Workspace Durable Object: the transaction boundary and single
 * writer for all Workspace state, including SQLite schema migrations.
 */
export class Workspace extends DurableObject<Env> {
  private readonly runner: WorkspaceTransactionRunner<SqlStorage>;
  private readonly botWaits = new BotWaits();
  /** Consecutive failed search index rebuild units, and when to try the next. */
  private searchIndexRebuildFailures = 0;
  private searchIndexRebuildRetryAt = 0;
  private searchIndexRebuildLoggedAt = 0;
  /** After a failure to handle Reminders, when to try again. */
  private remindersRetryAt = 0;
  /** The same for Scheduled messages. */
  private scheduledMessagesRetryAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.runner = createWorkspaceTransactionRunner<SqlStorage>({
      transactionSync: (work) => this.ctx.storage.transactionSync(() => work(this.ctx.storage.sql)),
      closeSockets: (effect) => this.dispatchSocketClose(effect),
      publishRealtime: (effect) => this.dispatchRealtimePublish(effect),
      log: (effect) => this.dispatchAuditLog(effect),
      runMaintenance: () => this.runMaintenance(),
      ensureAlarm: () => this.ensureMaintenanceAlarm(),
    });
    // Run migrations and first-run setup state initialization before any RPC
    // is delivered, so a fresh deployment always has a current setup token (and
    // logs it) before the first request is answered.
    if (!warnedSharedClientIpKey && productionSharesOneClientIpKey(env)) {
      warnedSharedClientIpKey = true;
      logSharedClientIpKeyWarning();
    }
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.migrate();
        this.recordR2DeleteGrace();
        this.applyOperatorTwoFactorSetting();
        // An unfinished search index rebuild continues in the maintenance
        // alarm, so startup time does not depend on how much is left.
        if (!isSearchIndexRebuilding(this.ctx.storage.sql)) {
          this.warnAboutUnsearchableMessages();
        }
        await this.initializeSetupState();
        await this.ensureMaintenanceAlarm();
      } catch (error) {
        logWorkspaceError({
          msg:
            error instanceof SchemaMismatchError
              ? "workspace startup failed: database written by an unreleased Migration 18; reset the development database"
              : "workspace startup failed",
          error,
        });
        throw error;
      }
    });
  }

  private dispatchSocketClose(effect: SocketCloseEffect): void {
    switch (effect.kind) {
      case "session":
        closeSocketsForSession(this.ctx, effect.sessionId, effect.reason);
        return;
      case "user":
        closeSocketsForUser(this.ctx, effect.userId, {
          exceptSessionId: effect.exceptSessionId,
          rotatedSessionId: effect.rotatedSessionId,
          reason: effect.reason,
        });
        return;
      default: {
        const _exhaustive: never = effect;
        return _exhaustive;
      }
    }
  }

  private dispatchRealtimePublish(effect: RealtimePublishEffect): void {
    switch (effect.kind) {
      case "message.created":
        publishMessageCreated(this.ctx, effect.input);
        this.wakeBots(effect.input.message.id);
        return;
      case "message.edited":
        publishMessageEdited(this.ctx, effect.input);
        return;
      case "message.deleted":
        publishMessageDeleted(this.ctx, effect.input);
        return;
      case "reply.created":
        publishReplyCreated(this.ctx, effect.input);
        this.wakeBots(effect.input.message.id);
        return;
      case "reaction.updated":
      case "link-preview.updated":
      case "poll.updated":
        publishMessageRefreshed(this.ctx, effect.kind, effect.conversationId, effect.messageId);
        return;
      case "conversation.updated":
        publishConversationUpdated(this.ctx, effect.conversationId, effect.affectedUserIds);
        return;
      case "read-state.updated":
        publishReadStateUpdated(this.ctx, effect.userId, effect.readState);
        return;
      case "user.updated":
        publishUserUpdated(this.ctx, effect.user);
        return;
      case "pin.updated":
        publishPinUpdated(this.ctx, effect.payload);
        return;
      case "channel-members.updated":
        publishChannelMembersUpdated(this.ctx, effect.channelId);
        return;
      case "channel-content.updated":
        publishChannelContentEvent(this.ctx, effect.event);
        return;
      case "admin-reset.updated":
        publishAdminResetUpdated(this.ctx, effect.userId, effect.reset);
        return;
      case "two-factor.updated":
        publishTwoFactorUpdated(this.ctx, effect.userId);
        return;
      case "favorite.updated":
        publishFavoriteUpdated(this.ctx, effect.userId, effect.favorite);
        return;
      case "alert-settings.updated":
        publishAlertSettingsUpdated(this.ctx, effect.userId, effect.alertSettings);
        return;
      case "custom-emoji":
        publishCustomEmojiEvent(this.ctx, effect.event);
        return;
      case "later.updated":
        publishLaterUpdated(this.ctx, effect.userId, effect.change);
        return;
      case "scheduled-messages.updated":
        publishScheduledMessagesUpdated(this.ctx, effect.userId, effect.counts);
        return;
      case "notification-preference.updated":
        publishNotificationPreferenceUpdated(
          this.ctx,
          effect.userId,
          effect.conversationId,
          effect.level,
        );
        return;
      default: {
        const _exhaustive: never = effect;
        return _exhaustive;
      }
    }
  }

  private wakeBots(messageId: string): void {
    this.botWaits.wake(() => listBotReaders(this.ctx.storage.sql, messageId));
  }

  private dispatchAuditLog(effect: AuditLogEffect): void {
    switch (effect.kind) {
      case "setup_completed":
        logSetupCompleted({
          workspaceId: effect.workspaceId,
          adminUserId: effect.adminUserId,
        });
        return;
      default: {
        const _exhaustive: never = effect.kind;
        return _exhaustive;
      }
    }
  }

  /**
   * WebSocket upgrade requests forwarded by the Worker for `/ws`. The DO runs
   * the single authoritative session check, upgrade throttling, and concurrent
   * socket cap before accepting a hibernatable socket, then schedules
   * maintenance alarm coverage only when session or rate-limit state changed.
   */
  override async fetch(request: Request): Promise<Response> {
    const { response, stateChanged } = await acceptRealtimeUpgrade(this.ctx, this.env, request);
    if (stateChanged) {
      await this.ensureMaintenanceAlarm();
    }
    return response;
  }

  /**
   * The realtime stream is strictly server-push only, and mutations remain
   * HTTP requests. Any unsolicited client frame closes the socket immediately
   * with 1008 Policy Violation so a misbehaving client cannot repeatedly wake
   * a hibernated Durable Object.
   */
  override async webSocketMessage(
    webSocket: WebSocket,
    _message: string | ArrayBuffer,
  ): Promise<void> {
    try {
      webSocket.close(1008, "Policy Violation");
    } catch {
      // The socket is already closing or closed.
    }
    handleSocketDisconnected(this.ctx, webSocket);
  }

  /** Completes the close handshake for a closing client socket and updates Presence. */
  override async webSocketClose(
    webSocket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      webSocket.close(code, reason);
    } catch {
      // The socket is already closed.
    }
    handleSocketDisconnected(this.ctx, webSocket);
  }

  override async webSocketError(webSocket: WebSocket, _error: unknown): Promise<void> {
    handleSocketDisconnected(this.ctx, webSocket);
  }

  /**
   * Durable Object maintenance alarm: sends the Scheduled messages whose time
   * came, alerts Members whose Reminders came due,
   * runs one unit of an unfinished search
   * index rebuild, sweeps expired pending Attachments, prunes expired/revoked
   * sessions and expired rate-limit buckets, closes sockets whose session is
   * no longer usable, and retries queued R2 object
   * deletions, then reschedules if work remains.
   */
  override async alarm(): Promise<void> {
    await this.sendDueScheduledMessages();
    this.fireReminders();
    this.continueSearchIndexRebuild();
    await this.runMaintenance();
  }

  /**
   * Sends one batch of the Scheduled messages whose time has come (ADR-0019),
   * each in its own transaction, so that one that can't be sent holds up no
   * other. What is left runs in the next alarm, which is set at once.
   */
  private async sendDueScheduledMessages(): Promise<void> {
    if (Date.now() < this.scheduledMessagesRetryAt) {
      return;
    }
    try {
      const due = this.ctx.storage.transactionSync(() =>
        listDueScheduledMessages(
          this.ctx.storage.sql,
          { limit: SCHEDULED_MESSAGES.batch },
          Date.now() + SCHEDULED_MESSAGES.earlyMs,
        ),
      );
      for (const id of due) {
        await this.sendDueScheduledMessage(id);
      }
    } catch (error) {
      this.scheduledMessagesRetryAt = Date.now() + SCHEDULED_MESSAGES.retryMs;
      logWorkspaceError({ msg: "scheduled message failed", error });
    }
  }

  private async sendDueScheduledMessage(id: string): Promise<void> {
    let stored = false;
    const effects = (due: DueScheduledMessage | null): WorkspacePostCommitEffects | undefined => {
      stored = true;
      return due === null
        ? undefined
        : {
            publishRealtime: [
              ...(due.sent === null ? [] : scheduledMessageSent(due.sent)),
              scheduledMessagesUpdated(due.userId, due.counts),
            ],
          };
    };
    try {
      const due = await this.runner.run(
        (sql, nowMs) =>
          sendDueScheduledMessage(sql, id, this.deliveryContext(sql, nowMs), {
            dueBeforeMs: nowMs + SCHEDULED_MESSAGES.earlyMs,
            nowMs,
          }),
        effects,
      );
      const sent = due?.sent;
      if (sent?.status === "created") {
        const context = { env: this.env, ctx: this.ctx, workspace: this };
        pushNewMessage(context, sent.message.id);
        previewLinkOf(context, sent.message);
      }
    } catch (error) {
      if (stored) {
        throw error;
      }
      logWorkspaceError({ msg: "scheduled message failed", error });
      await this.runner.run((sql) => failScheduledMessage(sql, id, "failed"), effects);
    }
  }

  private deliveryContext(sql: SqlStorage, nowMs: number): DeliveryContext {
    return {
      messageId: generateId("msg"),
      onlineUserIds: () => readOnlineUserIds(this.ctx, sql, nowMs),
    };
  }

  /**
   * Handles one batch of Reminders whose time has come: marks them as due in
   * one transaction, then tells the Members' open tabs, and then their devices.
   * Nothing waits for a push service (ADR-0017). What is left of a larger number
   * runs in the next alarm, which is set at once, so requests get their turn.
   */
  private fireReminders(): void {
    if (Date.now() < this.remindersRetryAt) {
      return;
    }
    try {
      const { fired, keys } = this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        return {
          fired: fireReminders(sql, { limit: REMINDERS.batch }, Date.now() + REMINDERS.earlyMs),
          keys: isPushEnabled(this.env) ? readVapidKeys(sql) : null,
        };
      });
      const pushes = fired.flatMap(({ alert, targets }) =>
        targets.length === 0 ? [] : [{ payload: alert, targets }],
      );
      if (keys !== null && pushes.length > 0) {
        this.ctx.waitUntil(
          pushReminders(this.env, keys, pushes, (endpoints) =>
            this.forgetPushEndpoints({ endpoints }),
          ),
        );
      }
      for (const { userId, messageId, reminder, alert } of fired) {
        publishLaterUpdated(this.ctx, userId, { messageId, saved: true, reminder, alert });
      }
    } catch (error) {
      this.remindersRetryAt = Date.now() + REMINDERS.retryMs;
      logWorkspaceError({ msg: "reminders failed", error });
    }
  }

  /**
   * Runs one unit of an unfinished search index rebuild unless a failed unit
   * is waiting out its retry delay. A failure leaves the Workspace serving and
   * Search unavailable, and is logged with the Message the rebuild stopped at.
   */
  private continueSearchIndexRebuild(): void {
    const sql = this.ctx.storage.sql;
    if (Date.now() < this.searchIndexRebuildRetryAt || !isSearchIndexRebuilding(sql)) {
      return;
    }
    try {
      const progress = this.ctx.storage.transactionSync(() =>
        rebuildSearchIndexUnit(sql, {
          maxMessages: resolveSearchIndexRebuildUnitMessages(this.env, SEARCH_INDEX_REBUILD.unitMessages),
          maxBytes: SEARCH_INDEX_REBUILD.unitBytes,
          maxMs: SEARCH_INDEX_REBUILD.unitMs,
          now: Date.now,
        }),
      );
      this.searchIndexRebuildFailures = 0;
      const now = Date.now();
      if (progress.finished || now - this.searchIndexRebuildLoggedAt >= SEARCH_INDEX_REBUILD.progressLogMs) {
        this.searchIndexRebuildLoggedAt = now;
        logSearchIndexRebuildProgress(progress);
      }
      if (progress.finished) {
        this.warnAboutUnsearchableMessages();
      }
    } catch (error) {
      this.searchIndexRebuildFailures += 1;
      const retryInMs = Math.min(
        SEARCH_INDEX_REBUILD.retryMs * 2 ** (this.searchIndexRebuildFailures - 1),
        SEARCH_INDEX_REBUILD.maxRetryMs,
      );
      this.searchIndexRebuildRetryAt = Date.now() + retryInMs;
      logSearchIndexRebuildFailed({
        error,
        attempt: this.searchIndexRebuildFailures,
        retryInMs,
        ...searchIndexRebuildPosition(sql),
      });
    }
  }

  /**
   * Computes the next maintenance alarm timestamp in ms, or null when nothing
   * requires future cleanup.
   */
  private computeNextMaintenanceAlarmAt(
    sql: SqlStorage,
    nowMs: number,
    options: { readonly forceCadenceWork?: boolean } = {},
  ): number | null {
    return computeNextMaintenanceAlarmAt({
      nowMs,
      sweepSeconds: resolveAttachmentCleanupSweepSeconds(this.env),
      dueWorkAt: this.dueWorkAt(sql, nowMs),
      cleanupDueAt: nextCleanupDueAtMs(sql, resolveR2DeleteGraceSeconds(this.env)),
      hasCadenceWork:
        options.forceCadenceWork === true ||
        hasPendingAttachmentsInTransaction(sql) ||
        hasPendingAvatarReservationsInTransaction(sql) ||
        hasPrunableSessionsInTransaction(sql, nowMs) ||
        hasRateLimitBucketsInTransaction(sql),
      nextSessionExpiryMs: nextActiveSessionExpiryMsInTransaction(sql),
    });
  }

  /**
   * When the alarm has to run for work that can't wait for a sweep: the next
   * Reminder, Scheduled message, or unit of a search index rebuild. Null for none.
   */
  private dueWorkAt(sql: SqlStorage, nowMs: number): number | null {
    const reminderAt = nextReminderAtMs(sql);
    const scheduledAt = nextScheduledMessageAtMs(sql);
    const times = [
      this.searchIndexRebuildDueAt(sql, nowMs),
      // Never this very moment, for the reason below.
      reminderAt === null ? null : Math.max(nowMs + 1, reminderAt, this.remindersRetryAt),
      scheduledAt === null
        ? null
        : Math.max(nowMs + 1, scheduledAt, this.scheduledMessagesRetryAt),
    ].filter((at): at is number => at !== null);
    return times.length === 0 ? null : Math.min(...times);
  }

  /**
   * When the next search index rebuild unit is due, or null when no rebuild
   * is unfinished: at once, or after a failed unit's retry delay. One
   * millisecond on, because workerd drops an alarm set, from its own handler,
   * for the time of the alarm that is running.
   */
  private searchIndexRebuildDueAt(sql: SqlStorage, nowMs: number): number | null {
    return isSearchIndexRebuilding(sql)
      ? Math.max(nowMs + 1, this.searchIndexRebuildRetryAt)
      : null;
  }

  /**
   * Ensures a maintenance alarm is scheduled while Reminders, Scheduled messages, pending Attachment/Avatar
   * expiry, queued R2 cleanup, sessions, or rate-limit buckets exist. Never
   * pushes an earlier existing alarm later.
   */
  private async ensureMaintenanceAlarm(): Promise<void> {
    const nextAt = this.ctx.storage.transactionSync(() =>
      this.computeNextMaintenanceAlarmAt(this.ctx.storage.sql, Date.now()),
    );
    await ensureScheduledAlarm(this.ctx.storage, nextAt);
  }

  /**
   * Drains one SQLite R2 cleanup queue (`attachment_cleanup` or
   * `avatar_cleanup`) in a bounded batch (oldest-first, LIMIT 100) of rows
   * whose R2 delete grace has passed: deletes queued objects one key at a
   * time, removes only succeeded rows via batched `IN (...)` queries, delays
   * the retry of a failed key, logs a safe retry notice if any delete failed,
   * and reports whether the batch limit was reached. This is the only place
   * the Worker deletes an R2 object.
   */
  private async drainCleanupQueue(queue: {
    table: CleanupQueueTable;
    retryMessage: WorkspaceErrorMessage;
    retryErrorName: WorkspaceNamedError;
  }): Promise<{ hitBatchLimit: boolean }> {
    const outcome = await drainCleanupQueueBatch({
      table: queue.table,
      transactionSync: (work) => this.ctx.storage.transactionSync(() => work(this.ctx.storage.sql)),
      deleteObjectKeys: (objectKeys) => deleteQueuedObjectKeys(this.env.FILES, objectKeys),
      nowMs: Date.now(),
      graceSeconds: resolveR2DeleteGraceSeconds(this.env),
      retryBaseMs: resolveAttachmentCleanupSweepSeconds(this.env) * 1000,
    });
    if (outcome.failedKeys.length > 0) {
      // No filenames, keys, or bytes in logs: only that a retry is pending.
      logWorkspaceError({
        msg: queue.retryMessage,
        errorName: queue.retryErrorName,
      });
    }
    return { hitBatchLimit: outcome.hitBatchLimit };
  }

  /**
   * Runs one maintenance pass: removes expired pending Attachments and expired
   * pending Avatar reservations, prunes expired/revoked sessions and expired
   * rate-limit buckets, and attempts bounded-batch queued R2 object deletions
   * across both cleanup queues. Successfully deleted queue rows are removed;
   * failed keys remain queued and an alarm is scheduled for the next sweep
   * whenever work remains or either queue sweep hit the batch limit.
   */
  private async runMaintenance(): Promise<void> {
    try {
      const nowMs = Date.now();
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        expirePendingAttachmentsInTransaction(sql, nowMs);
        expirePendingAvatarsInTransaction(sql, nowMs);
        pruneSessionsInTransaction(sql, nowMs);
        pruneExpiredRateLimitBucketsInTransaction(sql, this.env, nowMs);
      });
      closeUnauthorizedSockets(this.ctx);
      const attachmentDrain = await this.drainCleanupQueue({
        table: "attachment_cleanup",
        retryMessage: "attachment cleanup retry scheduled",
        retryErrorName: "AttachmentCleanupError",
      });
      const avatarDrain = await this.drainCleanupQueue({
        table: "avatar_cleanup",
        retryMessage: "avatar cleanup retry scheduled",
        retryErrorName: "AvatarCleanupError",
      });
      const hitBatchLimit = attachmentDrain.hitBatchLimit || avatarDrain.hitBatchLimit;
      const nextAt = this.ctx.storage.transactionSync(() =>
        this.computeNextMaintenanceAlarmAt(this.ctx.storage.sql, Date.now(), {
          forceCadenceWork: hitBatchLimit,
        }),
      );
      if (nextAt !== null) {
        await this.ctx.storage.setAlarm(nextAt);
      }
    } catch (error) {
      logWorkspaceError({ msg: "attachment maintenance failed", error });
      try {
        // Retry the sweep at its interval, but keep Reminders and Scheduled messages on time and an
        // unfinished rebuild moving at its own pace.
        const nowMs = Date.now();
        const sweepAt = attachmentMaintenanceAt(nowMs, resolveAttachmentCleanupSweepSeconds(this.env));
        const dueAt = this.dueWorkAt(this.ctx.storage.sql, nowMs);
        await this.ctx.storage.setAlarm(dueAt === null ? sweepAt : Math.min(sweepAt, dueAt));
      } catch {
        // The next mutation or DO restart schedules maintenance again.
      }
    }
  }

  /**
   * Applies pending application migrations inside one SQLite transaction.
   * Idempotent: already-applied migrations are skipped, so it is safe to call
   * again when a DO instance handles a request.
   */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    const appliedAt = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      sql.exec(CREATE_SCHEMA_MIGRATIONS_TABLE);
      const row = sql
        .exec<{ version: number }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
        .one();
      const appliedVersion = Number(row.version);
      for (const migration of planMigrations(appliedVersion, MIGRATIONS)) {
        for (const statement of migration.statements) {
          sql.exec(statement);
        }
        sql.exec(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          migration.version,
          migration.name,
          appliedAt,
        );
      }
      assertMigration18Schema(sql);
    });
  }

  /**
   * Records the R2 delete grace in force, so the `backup_contract` view that a
   * backup reads from a snapshot of this database reports it. Warns, once per
   * start, when the setting is invalid and the default is used.
   */
  private recordR2DeleteGrace(): void {
    const { seconds, invalid } = readR2DeleteGraceSetting(this.env);
    if (invalid) {
      logR2DeleteGraceInvalid(seconds);
    }
    if (isBackupStatusTokenHashInvalid(this.env)) {
      logBackupStatusTokenInvalid();
    }
    this.ctx.storage.sql.exec("UPDATE r2_delete_grace SET seconds = ? WHERE seconds != ?", seconds, seconds);
  }

  /**
   * Turns off two-factor sign-in for the Member the operator named, once
   * (ADR-0014). A Handle that matches nobody is logged as an error and does not
   * keep the server from starting.
   */
  private applyOperatorTwoFactorSetting(): void {
    const handle = resolveTurnOffTwoFactorHandle(this.env);
    const result = this.ctx.storage.transactionSync(() =>
      applyOperatorTurnOff(this.ctx.storage.sql, handle, Date.now()),
    );
    if (result.status !== "not_set" && !loggedOperatorTwoFactor) {
      loggedOperatorTwoFactor = true;
      logOperatorTwoFactor(result);
    }
  }

  /** Logs a warning while any live Message has no search index entry. */
  private warnAboutUnsearchableMessages(): void {
    const count = countUnsearchableMessages(this.ctx.storage.sql);
    if (count > 0) {
      logUnsearchableMessages(count);
    }
  }

  /**
   * While no Workspace exists, generates a fresh setup token, stores only its
   * hash, and logs the setup URL and token to stdout. Restarting workerd before
   * setup therefore rotates the token and invalidates the previous one, while a
   * DO re-created in the same process keeps the token it already logged. Once a
   * Workspace exists, any stale token hash is cleared and nothing is logged.
   */
  private async initializeSetupState(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = new Date().toISOString();

    if (workspaceExists(sql)) {
      this.ctx.storage.transactionSync(() => clearSetupTokenIfPresent(sql, now));
      return;
    }

    if (loggedSetupTokenHash !== null && readSetupTokenHash(sql) === loggedSetupTokenHash) {
      return;
    }
    const setupToken = generateSetupToken();
    const tokenHash = await hashSetupToken(setupToken);
    this.ctx.storage.transactionSync(() => storeSetupToken(sql, tokenHash, now));
    loggedSetupTokenHash = tokenHash;

    const setupUrl = resolveSetupUrl(this.env);
    if (setupUrl === null) {
      logWorkspaceError({
        msg: "first-run setup URL unavailable",
        errorName: "ConfigurationError",
      });
    }
    logSetupRequired({ setupUrl, setupToken });
  }

  /**
   * Whether setup is still required, and for a Member with a usable session
   * everything the first screen needs, with the mark that tells their first
   * WebSocket whether anything changed since.
   */
  async openConfab(
    input: OpenConfabInput,
  ): Promise<SetupStatus & { mark: string; opened: OpenConfabResult | null }> {
    return this.runner.run(
      (sql, nowMs) => ({
        ...readSetupStatus(sql),
        mark: recentChangesOf(this.ctx).mark(),
        opened: openConfabInTransaction(sql, input, nowMs),
      }),
      ({ opened }) => (opened?.session.rolled === true ? { maintenance: "ensure_alarm" } : undefined),
    );
  }

  /** Reports whether first-run setup is still required. */
  async getSetupStatus(): Promise<SetupStatus> {
    return this.runner.run((sql) => readSetupStatus(sql));
  }

  /** Atomically checks setup state, applies throttling, and verifies the setup token hash. */
  async beginSetupAttempt(input: SetupAttemptInput): Promise<SetupAttemptResult> {
    return this.runner.run(
      (sql, nowMs) => evaluateSetupAttempt(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically creates the Workspace, first Admin, session, and #general
   * Channel, consumes the setup token, and closes setup.
   */
  async completeSetup(input: CompleteSetupInput): Promise<CompleteSetupResult> {
    return this.runner.run(
      (sql, nowMs) => completeSetupInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "created"
          ? {
              log: {
                kind: "setup_completed",
                workspaceId: input.workspaceId,
                adminUserId: input.userId,
              },
              maintenance: "ensure_alarm",
            }
          : undefined,
    );
  }

  /** Where the acting Member is signed in. */
  async listOwnSessions(input: SessionOwner): Promise<ListOwnSessionsResult> {
    return this.runner.run((sql, nowMs) => listOwnSessionsInTransaction(sql, input, nowMs));
  }

  /**
   * Ends one of the acting Member's sessions and closes its WebSockets. Its
   * push subscription belongs to the session and stops with it.
   */
  async endOwnSession(input: EndOwnSessionInput): Promise<EndOwnSessionResult> {
    return this.runner.run(
      (sql, nowMs) =>
        endOwnSessionInTransaction(sql, input, resolveRateLimit(this.env, "sessionEnd"), nowMs),
      (result) =>
        result.status === "unauthenticated"
          ? undefined
          : {
              closeSockets:
                result.status === "ended"
                  ? [{ kind: "session", sessionId: input.targetSessionId }]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Validates a session token hash, rolls the expiry forward only when
   * due (scheduling maintenance alarm coverage on rolled sessions), and returns
   * the acting identity, session id, and roll flag, or null when unusable.
   */
  async authenticateSession(input: {
    tokenHash: string;
    device: SessionDevice;
  }): Promise<AuthenticatedSession | null> {
    return this.runner.run(
      (sql, nowMs) => readAuthenticatedSession(sql, input.tokenHash, nowMs, input.device),
      (session) => (session !== null && session.rolled ? { maintenance: "ensure_alarm" } : undefined),
    );
  }

  /**
   * Atomically consumes a sign-in throttling attempt and reads the candidate
   * User's stored password hash and Membership status by normalized email.
   */
  async beginSignIn(input: BeginSignInInput): Promise<BeginSignInResult> {
    return this.runner.run(
      (sql, nowMs) => evaluateSignInAttempt(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically creates a fresh session after the Worker verified the password
   * hash, rotating out any session presented on the sign-in request.
   */
  async completeSignIn(input: CompleteSignInInput): Promise<CompleteSignInResult> {
    return this.runner.run(
      (sql, nowMs) =>
        completeSignInInTransaction(sql, input, resolveRateLimit(this.env, "twoFactorCode"), nowMs),
      (result) =>
        result.status === "created"
          ? {
              // Signing in from a shared device rotates the presented session out; any
              // socket authenticated by that session must stop receiving events.
              closeSockets:
                result.revokedSessionId !== null
                  ? [{ kind: "session", sessionId: result.revokedSessionId }]
                  : undefined,
              publishRealtime: result.usedRecoveryCode
                ? [{ kind: "two-factor.updated", userId: input.userId }]
                : undefined,
              maintenance: "ensure_alarm",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Whether two-factor sign-in is on, and what the acting session should tell the Member. */
  async readTwoFactorState(input: SessionOwner): Promise<TwoFactorState> {
    return this.runner.run((sql, nowMs) => readTwoFactorStateInTransaction(sql, input, nowMs));
  }

  /** Counts one password guess and reads what the Worker needs to check it and a code. */
  async beginTwoFactorChange(input: SessionOwner): Promise<BeginTwoFactorChangeResult> {
    return this.runner.run(
      (sql, nowMs) =>
        beginTwoFactorChangeInTransaction(
          sql,
          { ...input, ...resolveRateLimit(this.env, "passwordChange") },
          nowMs,
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Keeps a new authenticator key until a code from the same session confirms it. */
  async startTwoFactor(
    input: VerifiedPasswordInput & { secret: string },
  ): Promise<StartTwoFactorResult> {
    return this.runner.run((sql, nowMs) => startTwoFactorInTransaction(sql, input, nowMs));
  }

  /** Counts one try at confirming the new key and reads it. */
  async beginTwoFactorConfirm(input: SessionOwner): Promise<BeginTwoFactorConfirmResult> {
    return this.runner.run(
      (sql, nowMs) =>
        beginTwoFactorConfirmInTransaction(
          sql,
          input,
          {
            twoFactorCode: resolveRateLimit(this.env, "twoFactorCode"),
            profileUpdate: resolveRateLimit(this.env, "profileUpdate"),
          },
          nowMs,
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Turns two-factor sign-in on and tells the Member's other devices. */
  async confirmTwoFactor(input: ConfirmTwoFactorInput): Promise<ConfirmTwoFactorResult> {
    return this.runner.run(
      (sql, nowMs) => confirmTwoFactorInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "turned_on"
          ? { publishRealtime: [{ kind: "two-factor.updated", userId: input.userId }] }
          : undefined,
    );
  }

  /** Turns two-factor sign-in off and tells the Member's other devices. */
  async turnOffTwoFactor(
    input: VerifiedPasswordInput & { proof: SecondStepProof | null },
  ): Promise<TurnOffTwoFactorResult> {
    return this.runner.run(
      (sql, nowMs) =>
        turnOffTwoFactorInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "twoFactorCode"),
          nowMs,
        ),
      (result) => ({
        publishRealtime:
          result.status === "turned_off"
            ? [{ kind: "two-factor.updated", userId: input.userId }]
            : undefined,
        maintenance: "ensure_alarm",
      }),
    );
  }

  /** The acting session has shown its notices up to `lastSeenId`. */
  async dismissTwoFactorNotices(
    input: SessionOwner & { lastSeenId: number },
  ): Promise<{ status: "dismissed" } | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "profileUpdate", input.userId, nowMs, () =>
          dismissTwoFactorNoticesInTransaction(sql, input),
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Revokes one server-side session record (used by sign-out) and closes every
   * WebSocket authenticated by that session so a signed-out session cannot keep
   * receiving events.
   */
  async revokeSession(input: { sessionId: string }): Promise<boolean> {
    return this.runner.run(
      (sql, nowMs) => revokeSessionRecord(sql, input.sessionId, nowMs),
      (revoked) =>
        revoked
          ? {
              closeSockets: [{ kind: "session", sessionId: input.sessionId }],
              maintenance: "ensure_alarm",
            }
          : undefined,
    );
  }

  /** Everyone's Custom status, for the marks beside names. */
  async listCustomStatuses(actingUserId: string): Promise<ListCustomStatusesResult> {
    return this.runner.run((sql, nowMs) =>
      listCustomStatusesInTransaction(sql, actingUserId, nowMs),
    );
  }

  /** Sets the acting Member's own Custom status, and tells every tab in the Workspace. */
  async setCustomStatus(input: {
    userId: string;
    customStatus: CustomStatus;
  }): Promise<SetCustomStatusResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "profileUpdate", input.userId, nowMs, () =>
          setCustomStatusInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok" ? userUpdatedEffects(result.identity) : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Clears the acting Member's own Custom status, and tells every tab in the Workspace. */
  async clearCustomStatus(userId: string): Promise<ClearCustomStatusResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "profileUpdate", userId, nowMs, () =>
          clearCustomStatusInTransaction(sql, userId, nowMs),
        ),
      (result) =>
        result.status === "ok" && result.changed
          ? userUpdatedEffects(result.identity)
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** The acting Member's own Quiet hours and Pause. */
  async readAlertSettings(userId: string): Promise<AlertSettings> {
    return this.runner.run((sql) => readAlertSettingsInTransaction(sql, userId));
  }

  /** Changes the acting Member's own Quiet hours or Pause, and tells their own tabs only. */
  async changeAlertSettings(input: {
    userId: string;
    change: AlertSettingsChange;
  }): Promise<ChangeAlertSettingsResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "profileUpdate", input.userId, nowMs, () =>
          changeAlertSettingsInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "alert-settings.updated",
                  userId: input.userId,
                  alertSettings: result.alertSettings,
                },
              ],
              ...PRUNE_RATE_LIMIT_BUCKETS,
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Updates the display name of an active User, broadcasts `user.updated` to
   * all active Workspace sockets after commit, and returns the refreshed identity.
   */
  async updateDisplayName(input: UpdateDisplayNameInput): Promise<UpdateDisplayNameResult> {
    return this.runner.run(
      (sql, nowMs) =>
        updateDisplayNameInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "profileUpdate"),
          nowMs,
        ),
      (result) =>
        result.status === "inactive"
          ? undefined
          : {
              publishRealtime:
                result.status === "updated"
                  ? [
                      {
                        kind: "user.updated",
                        user: toUserDirectoryIdentity(result.identity.user),
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Reserves an in-flight Avatar upload in SQLite and enforces per-Member
   * Avatar upload rate limiting, concurrent pending-Avatar caps, and the
   * unified Workspace local-R2 storage quota before reading request bytes or
   * writing to local R2.
   */
  async beginAvatarUpload(input: BeginAvatarUploadInput): Promise<BeginAvatarUploadResult> {
    const result = await this.runner.run(
      (sql, nowMs) =>
        beginAvatarUploadInTransaction(
          sql,
          input,
          { ...this.pictureLimits(), uploadRateLimit: resolveRateLimit(this.env, "avatarUpload") },
          nowMs,
        ),
      (result) =>
        result.status !== "unauthenticated" ? { maintenance: "ensure_alarm" } : undefined,
    );
    if (result.status === "workspace_storage_quota_exceeded") {
      this.logStorageQuotaReached("avatar");
    }
    return result;
  }

  /** What bounds the uploads of Avatars and Custom emoji. */
  private pictureLimits(): PictureReservationLimits {
    return {
      pendingTtlSeconds: resolveAvatarPendingTtlSeconds(this.env),
      maxPendingCount: resolveAvatarPendingMaxCount(this.env),
      maxWorkspaceBytes: resolveAttachmentQuotas(this.env).maxWorkspaceBytes,
    };
  }

  /**
   * Logs an upload the storage quota refused, with what fills the quota, so an
   * Admin can see how much of it is deleted files waiting out the R2 delete
   * grace and when the next of them is deleted.
   */
  private logStorageQuotaReached(upload: StorageQuotaReachedLogEvent["upload"]): void {
    const sql = this.ctx.storage.sql;
    const { storage, nextDeleteAt } = this.ctx.storage.transactionSync(() => ({
      storage: measureWorkspaceStorage(sql),
      nextDeleteAt: nextCleanupDueAtMs(sql, resolveR2DeleteGraceSeconds(this.env)),
    }));
    logStorageQuotaReached({
      upload,
      referencedBytes: storage.referencedBytes,
      waitingToBeDeletedBytes: storage.queuedBytes,
      quotaBytes: resolveAttachmentQuotas(this.env).maxWorkspaceBytes,
      nextDeleteAt: nextDeleteAt === null ? null : new Date(nextDeleteAt).toISOString(),
    });
  }

  /**
   * Discards an in-flight pending Avatar reservation after a failed validation
   * or upload, queueing its R2 object key for cleanup and awaiting immediate
   * maintenance when bytes may already have been written to local R2.
   */
  async discardPendingAvatar(
    input: DiscardPendingAvatarInput,
  ): Promise<DiscardPendingAvatarResult> {
    return this.runner.run(
      (sql, nowMs) => discardPendingAvatarInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "discarded" && result.queuedCleanup
          ? { maintenance: "run_maintenance" }
          : undefined,
    );
  }

  /**
   * Promotes a reserved Avatar upload for an active User, broadcasts
   * `user.updated` to all active Workspace sockets, and awaits cleanup of
   * any superseded or abandoned R2 object key after commit.
   */
  async setUserAvatar(input: SetUserAvatarInput): Promise<SetUserAvatarResult> {
    return this.runner.run(
      (sql, nowMs) => setUserAvatarInTransaction(sql, input, nowMs),
      (result) => ({
        publishRealtime:
          result.status === "updated"
            ? [{ kind: "user.updated", user: toUserDirectoryIdentity(result.identity.user) }]
            : undefined,
        maintenance: result.queuedCleanup ? "run_maintenance" : undefined,
      }),
    );
  }

  /**
   * Counts one attempt against the Member's limit and runs `write` only if it is within it. Call it
   * inside the write's transaction. It counts before the write looks anything up, so a refusal says
   * nothing about what exists.
   */
  private limited<Result>(
    sql: SqlStorage,
    policy: MemberRateLimitPolicyName,
    userId: string,
    nowMs: number,
    write: () => Result,
  ): Result | RateLimited {
    const { allowed, retryAfterSeconds } = consumeRateLimit(
      sql,
      { bucket: memberRateLimitBucket(policy, userId), ...resolveRateLimit(this.env, policy) },
      nowMs,
    );
    return allowed ? write() : { status: "rate_limited", retryAfterSeconds };
  }

  /**
   * Removes an active User's custom Avatar so they fall back to generated
   * initials, broadcasts `user.updated` when an Avatar was removed, and
   * awaits cleanup of the removed R2 object key after commit.
   */
  async removeUserAvatar(
    input: RemoveUserAvatarInput,
  ): Promise<RemoveUserAvatarResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "avatarUpload", input.userId, nowMs, () =>
          removeUserAvatarInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "updated" && result.queuedCleanup
          ? {
              publishRealtime: [
                {
                  kind: "user.updated",
                  user: toUserDirectoryIdentity(result.identity.user),
                },
              ],
              maintenance: "run_maintenance",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  async listCustomEmoji(actingUserId: string): Promise<ListCustomEmojiResult> {
    return this.runner.run((sql) => listCustomEmojiInTransaction(sql, actingUserId));
  }

  async resolveCustomEmojiPicture(input: {
    actingUserId: string;
    id: string;
  }): Promise<ResolveCustomEmojiPictureResult> {
    return this.runner.run((sql) => resolveCustomEmojiPictureInTransaction(sql, input));
  }

  /** Counts the attempt and reserves the upload, before the body is read. */
  async beginCustomEmojiUpload(input: {
    userId: string;
    id: string;
    objectKey: string;
    name: string;
    byteSize: number;
  }): Promise<BeginCustomEmojiUploadResult | RateLimited> {
    const result = await this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "customEmojiWrite", input.userId, nowMs, () =>
          beginCustomEmojiUploadInTransaction(sql, input, this.pictureLimits(), nowMs),
        ),
      () => ({ maintenance: "ensure_alarm" }),
    );
    if (result.status === "workspace_storage_quota_exceeded") {
      this.logStorageQuotaReached("custom_emoji");
    }
    return result;
  }

  /** Completes a reserved upload, and tells everyone. */
  async addCustomEmoji(input: AddCustomEmojiInput): Promise<AddCustomEmojiResult> {
    return this.runner.run(
      (sql, nowMs) => addCustomEmojiInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "custom-emoji",
                  event: {
                    type: "custom-emoji.added",
                    payload: { customEmoji: result.customEmoji },
                  },
                },
              ],
            }
          : { maintenance: "run_maintenance" },
    );
  }

  async removeCustomEmoji(input: {
    userId: string;
    id: string;
  }): Promise<RemoveCustomEmojiResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "customEmojiWrite", input.userId, nowMs, () =>
          removeCustomEmojiInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "custom-emoji",
                  event: { type: "custom-emoji.removed", payload: { id: input.id } },
                },
              ],
              maintenance: "run_maintenance",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Called by the Worker, before it fetches the page. */
  async wantsLinkPreview(input: WantsLinkPreviewInput): Promise<boolean> {
    return this.runner.run((sql) => wantsLinkPreviewInTransaction(sql, input));
  }

  /** Reserves the picture of a preview for the Message's author, before its bytes are written. */
  async reserveLinkPreviewPicture(input: {
    id: string;
    userId: string;
    objectKey: string;
    byteSize: number;
  }): Promise<ReservePictureResult> {
    const { id: pictureId, ...picture } = input;
    const result = await this.runner.run(
      (sql, nowMs) =>
        reservePicture(
          sql,
          { ...picture, pictureId, maxBytes: PREVIEW_PICTURE_MAX_BYTES },
          this.pictureLimits(),
          nowMs,
        ),
      () => ({ maintenance: "ensure_alarm" }),
    );
    if (result.status === "workspace_storage_quota_exceeded") {
      this.logStorageQuotaReached("link_preview");
    }
    return result;
  }

  /** Adds a fetched preview, unless the Message changed meanwhile, and shows it to everyone in the Conversation. */
  async addLinkPreview(input: AddLinkPreviewInput): Promise<AddLinkPreviewResult> {
    return this.runner.run(
      (sql, nowMs) => addLinkPreviewInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "added"
          ? {
              publishRealtime: [
                {
                  kind: "link-preview.updated",
                  conversationId: result.conversationId,
                  messageId: input.messageId,
                },
              ],
            }
          : { maintenance: "run_maintenance" },
    );
  }

  async removeLinkPreview(input: {
    actingUserId: string;
    messageId: string;
  }): Promise<RemoveLinkPreviewResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageEdit", input.actingUserId, nowMs, () =>
          removeLinkPreviewInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "removed"
          ? {
              publishRealtime: [
                {
                  kind: "link-preview.updated",
                  conversationId: result.conversationId,
                  messageId: input.messageId,
                },
              ],
              maintenance: "run_maintenance",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  async resolveLinkPreviewPicture(input: {
    actingUserId: string;
    id: string;
  }): Promise<ResolveLinkPreviewPictureResult> {
    return this.runner.run((sql) => resolveLinkPreviewPictureInTransaction(sql, input));
  }

  /** Resolves an Avatar image for download by an authenticated active Member. */
  async resolveAvatarDownload(
    input: ResolveAvatarDownloadInput,
  ): Promise<ResolveAvatarDownloadResult> {
    return this.runner.run((sql) => resolveAvatarDownloadInTransaction(sql, input));
  }

  /**
   * Atomically re-validates the current session, applies per-User password
   * change throttling, and returns the stored hash for the Worker to verify.
   */
  async beginPasswordChange(input: BeginPasswordChangeInput): Promise<BeginPasswordChangeResult> {
    return this.runner.run(
      (sql, nowMs) => beginPasswordChangeInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically installs a verified new password hash, rotates to a fresh
   * session, revokes every prior session for the User, closes stale sockets
   * bound to revoked sessions, and clears the throttle window.
   */
  async completePasswordChange(
    input: CompletePasswordChangeInput,
  ): Promise<CompletePasswordChangeResult> {
    return this.runner.run(
      (sql, nowMs) => completePasswordChangeInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "changed"
          ? {
              // Every prior session for this Member was revoked. Other sessions
              // receive immediate `session.revoked` + 4001 so other devices sign out
              // right away, while sockets bound to the rotated current session
              // (`input.sessionId`) close cleanly with `1000 "session_rotated"` so
              // the active browser tab reconnects with the rotated Set-Cookie header
              // instead of racing `GET /api/auth/me` with the old cookie.
              closeSockets: [
                {
                  kind: "user",
                  userId: input.userId,
                  exceptSessionId: input.newSessionId,
                  rotatedSessionId: input.sessionId,
                },
              ],
              maintenance: "ensure_alarm",
            }
          : undefined,
    );
  }

  /**
   * Atomically re-checks Admin authority and the Admin's throttle, rejects
   * emails already owned by a User, and stores a new hashed invite.
   */
  async createInvite(input: CreateInviteInput): Promise<CreateInviteResult> {
    return this.runner.run(
      (sql, nowMs) => createInviteInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /** Lists invite metadata and derived statuses for an active Admin. */
  async listInvites(input: ListInvitesInput): Promise<ListInvitesResult> {
    return this.runner.run((sql, nowMs) => listInvitesInTransaction(sql, input, nowMs));
  }

  /**
   * Atomically re-checks Admin authority and the resend throttle, then revokes
   * a pending invite and creates its replacement for the same email. The email
   * is sent by the Worker after this call returns, never inside it.
   */
  async resendInvite(input: ResendInviteInput): Promise<ResendInviteResult> {
    return this.runner.run(
      (sql, nowMs) => resendInviteInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Re-checks Admin authority, counts a "Send test email" attempt, and returns
   * the Admin's own address. The Worker sends the message after this returns.
   */
  async authorizeTestEmail(input: AuthorizeTestEmailInput): Promise<AuthorizeTestEmailResult> {
    return this.runner.run(
      (sql, nowMs) => authorizeTestEmailInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /** Revokes a pending invite for an active Admin. */
  async revokeInvite(input: RevokeInviteInput): Promise<RevokeInviteResult> {
    return this.runner.run(
      (sql, nowMs) => revokeInviteInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /** Consumes the per-client-IP attempt that gates the public reset-request endpoint. */
  async throttlePasswordResetRequest(
    input: ThrottlePasswordResetRequestInput,
  ): Promise<ThrottlePasswordResetRequestResult> {
    return this.runner.run(
      (sql, nowMs) => throttlePasswordResetRequestInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Says whether a self-service reset request for this address would create a
   * link now, without writing anything. Called after the public endpoint has
   * answered, before the Worker takes a send slot.
   */
  async checkPasswordResetRequest(input: CheckPasswordResetRequestInput): Promise<CheckPasswordResetRequestResult> {
    return this.runner.run(
      (sql, nowMs) => checkPasswordResetRequestInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Looks up the Member by address and, for an active Member within the
   * address and Workspace caps, stores a one-hour self-service reset link
   * created by the Member. Called after the public endpoint has answered.
   */
  async requestPasswordReset(input: RequestPasswordResetInput): Promise<RequestPasswordResetResult> {
    return this.runner.run(
      (sql, nowMs) => requestPasswordResetInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically consumes an inspection throttle attempt and returns bound
   * invite details only when the token hash matches a valid pending invite.
   */
  async inspectInvite(input: InspectInviteInput): Promise<InspectInviteResult> {
    return this.runner.run(
      (sql, nowMs) => inspectInviteInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically consumes an acceptance attempt and checks the pending invite,
   * bound email, and Handle availability before the Worker spends KDF work.
   */
  async beginInviteAccept(input: BeginInviteAcceptInput): Promise<BeginInviteAcceptResult> {
    return this.runner.run(
      (sql, nowMs) => beginInviteAcceptInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically creates the invitee's User, Member Membership, #general
   * membership, and session, and consumes the invite. Accepting while
   * presenting an existing session rotates that session out; any socket
   * authenticated by it is closed so it stops receiving events.
   * Members hear that #general's list changed.
   */
  async completeInviteAccept(
    input: CompleteInviteAcceptInput,
  ): Promise<CompleteInviteAcceptResult> {
    return this.runner.run(
      (sql, nowMs) => completeInviteAcceptInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "created"
          ? {
              // Accepting an invite from an existing browser rotates the presented
              // session out; any socket authenticated by that session must stop
              // receiving events. A presented token matching no active session revokes
              // nothing and closes nothing.
              closeSockets:
                result.revokedSessionId !== null
                  ? [{ kind: "session", sessionId: result.revokedSessionId }]
                  : undefined,
              publishRealtime: [
                {
                  kind: "channel-members.updated",
                  channelId: result.identity.generalChannel.id,
                },
              ],
              maintenance: "ensure_alarm",
            }
          : undefined,
    );
  }

  /** Lists every Member with email, role, status, timestamps, Avatar, and reset metadata for an active Admin. */
  async listAdminMembers(input: ListAdminMembersInput): Promise<ListAdminMembersResult> {
    return this.runner.run((sql, nowMs) => listAdminMembersInTransaction(sql, input, nowMs));
  }

  /** Counts one backup status post that carried the token; false when the window is used up. */
  async throttleBackupStatusPost(input: ThrottleBackupStatusInput): Promise<boolean> {
    return this.runner.run(
      (sql, nowMs) => throttleBackupStatusPostInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /** Replaces the host's last backup status. */
  async storeBackupStatus(post: BackupStatusPost): Promise<void> {
    this.runner.run((sql, nowMs) => storeBackupStatusInTransaction(sql, post, nowMs));
  }

  /** The last backup status, for an active Admin. */
  async getBackupReport(input: { actingUserId: string }): Promise<GetBackupReportResult> {
    return this.runner.run((sql) => getBackupReportInTransaction(sql, input));
  }

  /** Lists active Members for pickers: ID, Handle, display name, and derived Avatar only. */
  async listMemberDirectory(
    input: ListDirectoryMembersInput,
  ): Promise<ListDirectoryMembersResult> {
    return this.runner.run((sql) => listDirectoryMembersInTransaction(sql, input));
  }

  /** Lists the public Channel directory with joined status for an active Member. */
  async listPublicChannels(input: ListPublicChannelsInput): Promise<ListPublicChannelsResult> {
    return this.runner.run((sql) => listPublicChannelsInTransaction(sql, input));
  }

  /**
   * Atomically creates a Channel and auto-joins its creator. The creator's
   * tabs receive a `conversation.updated` summary; there is no global directory
   * broadcast to other Members.
   */
  async createChannel(input: CreateChannelInput): Promise<CreateChannelResult> {
    return this.runner.run(
      (sql, nowMs) => createChannelInTransaction(sql, input, nowMs),
      (result) => ({
        publishRealtime:
          result.status === "created"
            ? [
                {
                  kind: "conversation.updated",
                  conversationId: result.channel.id,
                  affectedUserIds: [input.actingUserId],
                },
                ...result.tookSlugFrom.map(conversationUpdated),
              ]
            : undefined,
        maintenance: "ensure_alarm",
      }),
    );
  }

  /** Renames a Channel and tells its members, and those of a Channel that lost the name. */
  async renameChannel(input: RenameChannelInput): Promise<RenameChannelResult> {
    return this.runner.run(
      (sql, nowMs) =>
        renameChannelInTransaction(sql, input, resolveRateLimit(this.env, "channelCreate"), nowMs),
      (result) => ({
        publishRealtime:
          result.status === "renamed" && result.changed
            ? [input.channelId, ...result.tookSlugFrom].map(conversationUpdated)
            : undefined,
        maintenance: "ensure_alarm",
      }),
    );
  }

  /** Archives a Channel or brings it back, and tells its members. */
  async setChannelArchived(input: SetChannelArchivedInput): Promise<SetChannelArchivedResult> {
    return this.runner.run(
      (sql, nowMs) =>
        setChannelArchivedInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "channelTopic"),
          nowMs,
        ),
      (result) => ({
        publishRealtime:
          result.status === "ok" && result.changed
            ? [conversationUpdated(input.channelId)]
            : undefined,
        maintenance: "ensure_alarm",
      }),
    );
  }

  /**
   * Updates or clears a Channel's topic (Admin-only on `#general`, active
   * Channel members on all other Channels) and broadcasts `conversation.updated`
   * to currently authorized Channel members when the topic changed.
   */
  async updateChannelTopic(input: UpdateChannelTopicInput): Promise<UpdateChannelTopicResult> {
    return this.runner.run(
      (sql, nowMs) =>
        updateChannelTopicInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "channelTopic"),
          nowMs,
        ),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "updated" && result.changed
                  ? [conversationUpdated(input.channelId)]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /** Lists the acting Member's sidebar Conversation summaries. */
  async listConversations(input: ListConversationsInput): Promise<ListConversationsResult> {
    return this.runner.run((sql) => listConversationsInTransaction(sql, input));
  }

  /**
   * Atomically updates the acting Member's Notification preference for one
   * accessible Conversation and syncs it to all of their open sockets.
   */
  async setConversationNotificationPreference(
    input: SetConversationNotificationPreferenceInput,
  ): Promise<SetConversationNotificationPreferenceResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "notificationPreference", input.actingUserId, nowMs, () =>
          setConversationNotificationPreferenceInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "notification-preference.updated",
                  userId: input.actingUserId,
                  conversationId: result.conversationId,
                  level: result.level,
                },
              ],
              maintenance: "ensure_alarm",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Makes a Conversation one of the acting Member's Favorites, or takes it off, on all their devices. */
  async setConversationFavorite(
    input: SetConversationFavoriteInput,
  ): Promise<SetConversationFavoriteResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "notificationPreference", input.actingUserId, nowMs, () =>
          setConversationFavoriteInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "favorite.updated",
                  userId: input.actingUserId,
                  favorite: {
                    conversationId: result.conversationId,
                    favoritedAt: result.favoritedAt,
                  },
                },
              ],
              ...PRUNE_RATE_LIMIT_BUCKETS,
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Lists one cursor-paged page of the acting Member's direct Mentions
   * newest-first. Conversation access, Tombstone state, and Mention deletion
   * are re-checked inside the read transaction; this read has no side effects.
   */
  async listMentions(input: ListMentionsInput): Promise<ListMentionsResult> {
    return this.runner.run((sql) => listMentionsInTransaction(sql, input));
  }

  /**
   * Atomically advances the acting Member's Conversation read position
   * monotonically, capped at the newest Message, and returns the updated
   * Conversation read state. An older or equal submission is a safe no-op that
   * still reports the current state. Only the requesting Member's position can
   * change.
   */
  async markConversationRead(
    input: MarkConversationReadInput,
  ): Promise<MarkConversationReadResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "readMark", input.actingUserId, nowMs, () =>
          markConversationReadInTransaction(sql, input, nowMs),
        ),
      (result) =>
        // A tab that was out of date learns that from its answer. The others know already.
        result.status === "ok" && !result.stale
          ? {
              // Every tab of the requesting Member stays in sync, including safe no-op
              // submissions; no other User's sockets receive this event.
              publishRealtime: [
                {
                  kind: "read-state.updated",
                  userId: input.actingUserId,
                  readState: {
                    conversationReadState: result.readState,
                    threadReadState: null,
                  },
                },
              ],
              maintenance: "ensure_alarm",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Atomically advances the acting Member's Thread read position monotonically,
   * capped at the Thread's newest Message. Non-participants receive the
   * read-only non-participant state without a write. Only the requesting
   * Member's position can change.
   */
  async markThreadRead(input: MarkThreadReadInput): Promise<MarkThreadReadResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "readMark", input.actingUserId, nowMs, () =>
          markThreadReadInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok" && result.threadState.participant && !result.stale
          ? {
              // Participant tabs (including the requester's other tabs) receive the
              // updated Thread read state; when the Thread read also cleared Reply
              // Mention unread, the same event carries the updated Conversation read
              // state so sidebar mention badges update atomically. A non-participant
              // no-op emits nothing.
              publishRealtime: [
                {
                  kind: "read-state.updated",
                  userId: input.actingUserId,
                  readState: {
                    conversationReadState: result.conversationReadState,
                    threadReadState: result.threadState,
                  },
                },
              ],
              maintenance: "ensure_alarm",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Makes a Message and everything after it unread again for the acting Member. Only
   * their own tabs and devices are told, and no notification follows.
   */
  async markUnread(input: MarkUnreadInput): Promise<MarkUnreadResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "readMark", input.actingUserId, nowMs, () =>
          markUnreadInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "ok"
          ? {
              publishRealtime: [
                {
                  kind: "read-state.updated",
                  userId: input.actingUserId,
                  readState: {
                    conversationReadState: result.conversationReadState,
                    threadReadState: result.threadReadState,
                  },
                },
              ],
              maintenance: "ensure_alarm",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** One page of the acting Member's Later list, newest entry first. */
  async listLater(input: ListLaterInput): Promise<ListLaterResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterRead", input.actingUserId, nowMs, () =>
          listLaterInTransaction(sql, input),
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** One page of the Threads that the acting Member takes part in, newest Reply first. */
  async listThreads(input: ListThreadsInput): Promise<ListThreadsResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "threadList", input.actingUserId, nowMs, () =>
          listThreadsInTransaction(sql, input),
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** The IDs of the Messages on the acting Member's Later list. */
  async listLaterIds(actingUserId: string): Promise<ListLaterIdsResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterRead", actingUserId, nowMs, () =>
          listLaterIdsInTransaction(sql, actingUserId),
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Puts a Message on the acting Member's Later list, and tells only their own sockets. */
  async saveForLater(input: SaveForLaterInput): Promise<SaveForLaterResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterWrite", input.actingUserId, nowMs, () =>
          saveForLaterInTransaction(sql, input, nowMs),
        ),
      (result) => laterEffects(input, result, true),
    );
  }

  /** Takes a Message off the acting Member's Later list, and tells only their own sockets. */
  async removeFromLater(input: RemoveFromLaterInput): Promise<RemoveFromLaterResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterWrite", input.actingUserId, nowMs, () =>
          removeFromLaterInTransaction(sql, input),
        ),
      (result) => laterEffects(input, result, false),
    );
  }

  /** The acting Member's own Scheduled messages. */
  async listScheduledMessages(
    actingUserId: string,
  ): Promise<ListScheduledMessagesResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterRead", actingUserId, nowMs, () =>
          listScheduledMessagesInTransaction(sql, actingUserId),
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** How many Scheduled messages the acting Member has. */
  async countScheduledMessages(
    actingUserId: string,
  ): Promise<{ status: "ok"; counts: ScheduledMessageCounts } | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "laterRead", actingUserId, nowMs, () => ({
          status: "ok" as const,
          counts: readScheduledMessageCounts(sql, actingUserId),
        })),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Schedules a Message. It counts as sent now for the rate limit, and not again at its time. */
  async scheduleMessage(input: ScheduleMessageInput): Promise<ScheduleMessageResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageSend", input.actingUserId, nowMs, () =>
          scheduleMessageInTransaction(sql, input, nowMs),
        ),
      (result) => scheduledMessageEffects(input.actingUserId, result),
    );
  }

  /** Changes the text or the time of the acting Member's own Scheduled message. */
  async editScheduledMessage(
    input: EditScheduledMessageInput,
  ): Promise<EditScheduledMessageResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageEdit", input.actingUserId, nowMs, () =>
          editScheduledMessageInTransaction(sql, input, nowMs),
        ),
      (result) => scheduledMessageEffects(input.actingUserId, result),
    );
  }

  /** Deletes the acting Member's own Scheduled message. */
  async cancelScheduledMessage(input: {
    actingUserId: string;
    id: string;
  }): Promise<CancelScheduledMessageResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageDelete", input.actingUserId, nowMs, () =>
          cancelScheduledMessageInTransaction(sql, input),
        ),
      (result) => scheduledMessageEffects(input.actingUserId, result),
    );
  }

  /** Sends the acting Member's own Scheduled message now. */
  async sendScheduledMessage(input: {
    actingUserId: string;
    id: string;
  }): Promise<SendScheduledMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageSend", input.actingUserId, nowMs, () =>
          sendScheduledMessageInTransaction(sql, input, this.deliveryContext(sql, nowMs), nowMs),
        ),
      (result) =>
        result.status === "created" || result.status === "replayed"
          ? {
              publishRealtime: [
                ...scheduledMessageSent(result),
                scheduledMessagesUpdated(input.actingUserId, result.counts),
              ],
              ...PRUNE_RATE_LIMIT_BUCKETS,
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Lists pinned live Messages newest-pinned-first for an authorized Conversation member. */
  async listConversationPins(
    input: ListConversationPinsInput,
  ): Promise<ListConversationPinsResult> {
    return this.runner.run((sql) => listConversationPinsInTransaction(sql, input));
  }

  /**
   * Atomically pins a live Message in a Conversation, enforcing `pinToggle`
   * rate limits, post access, and the 25-pin cap, and broadcasts `pin.updated`
   * to authorized Conversation members when a new Pin was created.
   */
  async pinMessage(input: PinMessageInput): Promise<PinMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        pinMessageInTransaction(sql, input, resolveRateLimit(this.env, "pinToggle"), nowMs),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "pinned"
                  ? [
                      {
                        kind: "pin.updated",
                        payload: {
                          conversationId: input.conversationId,
                          action: "pinned",
                          messageId: input.messageId,
                          pinCount: result.pinCount,
                        },
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically unpins a live Message in a Conversation, enforcing `pinToggle`
   * rate limits and post access, and broadcasts `pin.updated` when a Pin row
   * was actually removed.
   */
  async unpinMessage(input: UnpinMessageInput): Promise<UnpinMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        unpinMessageInTransaction(sql, input, resolveRateLimit(this.env, "pinToggle"), nowMs),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "ok" && result.removed
                  ? [
                      {
                        kind: "pin.updated",
                        payload: {
                          conversationId: input.conversationId,
                          action: "unpinned",
                          messageId: input.messageId,
                          pinCount: result.pinCount,
                        },
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /** Lists a Channel's Projects with their Task counts, oldest first. */
  async listProjects(input: ListProjectsInput): Promise<ListProjectsResult> {
    return this.runner.run((sql) => listProjectsInTransaction(sql, input));
  }

  /** Reads one Project with all of its Tasks. */
  async getProject(input: ProjectRefInput): Promise<GetProjectResult> {
    return this.runner.run((sql) => getProjectInTransaction(sql, input));
  }

  async createProject(input: CreateProjectInput): Promise<CreateProjectResult> {
    return this.runner.run(
      (sql, nowMs) => createProjectInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      projectSavedEffects,
    );
  }

  async renameProject(input: RenameProjectInput): Promise<RenameProjectResult> {
    return this.runner.run(
      (sql, nowMs) => renameProjectInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      projectSavedEffects,
    );
  }

  async changeChart(input: ChangeChartInput): Promise<ChangeChartResult> {
    return this.runner.run(
      (sql, nowMs) => changeChartInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      projectSavedEffects,
    );
  }

  async deleteProject(input: ProjectRefInput): Promise<DeleteProjectResult> {
    return this.runner.run(
      (sql, nowMs) => deleteProjectInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      (result) =>
        result.status === "ok"
          ? channelContentEffects({
              type: "project.updated",
              payload: {
                conversationId: result.conversationId,
                projectId: result.projectId,
                project: null,
              },
            })
          : channelContentEffects(),
    );
  }

  async createTask(input: CreateTaskDomainInput): Promise<TaskWriteResult> {
    return this.runner.run(
      (sql, nowMs) => createTaskInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      taskSavedEffects,
    );
  }

  async updateTask(input: UpdateTaskDomainInput): Promise<TaskWriteResult> {
    return this.runner.run(
      (sql, nowMs) => updateTaskInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      taskSavedEffects,
    );
  }

  async deleteTask(input: TaskRefInput): Promise<DeleteTaskResult> {
    return this.runner.run(
      (sql, nowMs) => deleteTaskInTransaction(sql, input, this.projectWriteLimit(), nowMs),
      (result) =>
        result.status === "ok"
          ? channelContentEffects({
              type: "task.updated",
              payload: {
                conversationId: result.project.conversationId,
                projectId: result.project.id,
                taskId: result.taskId,
                task: null,
                project: result.project,
              },
            })
          : channelContentEffects(),
    );
  }

  private projectWriteLimit(): RateLimitConfig {
    return resolveRateLimit(this.env, "projectWrite");
  }

  /** Lists a Channel's Whiteboards, oldest first. */
  async listWhiteboards(input: ListWhiteboardsInput): Promise<ListWhiteboardsResult> {
    return this.runner.run((sql) => listWhiteboardsInTransaction(sql, input));
  }

  /** Reads a Whiteboard's elements, or only those that changed since a version. */
  async getWhiteboard(input: GetWhiteboardInput): Promise<GetWhiteboardResult> {
    return this.runner.run((sql) => getWhiteboardInTransaction(sql, input));
  }

  async createWhiteboard(input: CreateWhiteboardInput): Promise<CreateWhiteboardResult> {
    return this.runner.run(
      (sql, nowMs) =>
        createWhiteboardInTransaction(sql, input, this.whiteboardWriteLimit(), nowMs),
      whiteboardSavedEffects,
    );
  }

  async renameWhiteboard(input: RenameWhiteboardInput): Promise<RenameWhiteboardResult> {
    return this.runner.run(
      (sql, nowMs) =>
        renameWhiteboardInTransaction(sql, input, this.whiteboardWriteLimit(), nowMs),
      whiteboardSavedEffects,
    );
  }

  /** Stores the elements a Member drew or changed. */
  async saveWhiteboardElements(input: SaveElementsInput): Promise<SaveElementsResult> {
    return this.runner.run(
      (sql, nowMs) => saveElementsInTransaction(sql, input, this.whiteboardWriteLimit(), nowMs),
      whiteboardSavedEffects,
    );
  }

  async deleteWhiteboard(input: WhiteboardRefInput): Promise<DeleteWhiteboardResult> {
    return this.runner.run(
      (sql, nowMs) =>
        deleteWhiteboardInTransaction(sql, input, this.whiteboardWriteLimit(), nowMs),
      (result) =>
        result.status === "ok"
          ? channelContentEffects({
              type: "whiteboard.updated",
              payload: {
                conversationId: result.item.conversationId,
                whiteboardId: result.item.id,
                whiteboard: null,
              },
            })
          : channelContentEffects(),
    );
  }

  private whiteboardWriteLimit(): RateLimitConfig {
    return resolveRateLimit(this.env, "whiteboardWrite");
  }

  /** Lists a Channel's Notes, oldest first. */
  async listNotes(input: ListNotesInput): Promise<ListNotesResult> {
    return this.runner.run((sql) => listNotesInTransaction(sql, input));
  }

  /** Reads a Note's text, or only what was stored since a version. */
  async getNote(input: GetNoteInput): Promise<GetNoteResult> {
    return this.runner.run((sql) => getNoteInTransaction(sql, input));
  }

  async createNote(input: CreateNoteInput): Promise<CreateNoteResult> {
    return this.runner.run(
      (sql, nowMs) => createNoteInTransaction(sql, input, this.noteWriteLimit(), nowMs),
      noteSavedEffects,
    );
  }

  async renameNote(input: RenameNoteInput): Promise<RenameNoteResult> {
    return this.runner.run(
      (sql, nowMs) => renameNoteInTransaction(sql, input, this.noteWriteLimit(), nowMs),
      noteSavedEffects,
    );
  }

  /** Stores what a Member wrote. */
  async saveNote(input: SaveNoteInput): Promise<SaveNoteResult> {
    return this.runner.run(
      (sql, nowMs) => saveNoteInTransaction(sql, input, this.noteWriteLimit(), nowMs),
      noteSavedEffects,
    );
  }

  async deleteNote(input: NoteRefInput): Promise<DeleteNoteResult> {
    return this.runner.run(
      (sql, nowMs) => deleteNoteInTransaction(sql, input, this.noteWriteLimit(), nowMs),
      (result) =>
        result.status === "ok"
          ? channelContentEffects({
              type: "note.updated",
              payload: {
                conversationId: result.item.conversationId,
                noteId: result.item.id,
                note: null,
              },
            })
          : channelContentEffects(),
    );
  }

  private noteWriteLimit(): RateLimitConfig {
    return resolveRateLimit(this.env, "noteWrite");
  }

  async listBots(input: { actingUserId: string }): Promise<ListBotsResult> {
    return this.runner.run((sql) => listBotsInTransaction(sql, input));
  }

  async listAllBots(input: { actingUserId: string }): Promise<ListBotsResult> {
    return this.runner.run((sql) => listAllBotsInTransaction(sql, input));
  }

  private botKeyLimits() {
    return {
      write: resolveRateLimit(this.env, "botWrite"),
      twoFactorCode: resolveRateLimit(this.env, "twoFactorCode"),
    };
  }

  async createBot(input: CreateBotInput): Promise<CreateBotResult> {
    return this.runner.run(
      (sql, nowMs) => createBotInTransaction(sql, input, this.botKeyLimits(), nowMs),
      (result) => botKeyEffects(result, input.userId),
    );
  }

  async replaceBotKey(input: BotKeyInput): Promise<ReplaceBotKeyResult> {
    return this.runner.run(
      (sql, nowMs) => replaceBotKeyInTransaction(sql, input, this.botKeyLimits(), nowMs),
      (result) => botKeyEffects(result, input.userId),
    );
  }

  /** Chooses what a bot reads, and tells the members of its Channels, whose list says so. */
  async setBotReads(input: SetBotReadsInput): Promise<SetBotReadsResult> {
    return this.runner.run(
      (sql, nowMs) =>
        setBotReadsInTransaction(sql, input, resolveRateLimit(this.env, "botWrite"), nowMs),
      botMemberListEffects,
    );
  }

  /** Stops a bot, and tells the members of every Channel it was in that the list changed. */
  async stopBot(input: StopBotInput): Promise<StopBotResult> {
    return this.runner.run(
      (sql, nowMs) =>
        stopBotInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, input.asAdmin ? "adminMember" : "botWrite"),
          nowMs,
        ),
      botMemberListEffects,
    );
  }

  /**
   * What is new for a bot, after at most `waitMs`. Each look is a transaction of its own that checks
   * the key and the bot's Channels again, so nothing decided before the wait counts after it.
   */
  async getBotUpdates(input: {
    keyHash: string;
    handled: BotCursor;
    waitMs: number;
  }): Promise<ReadBotUpdatesResult | RateLimited> {
    const confirmed = await this.runner.run(
      (sql, nowMs) =>
        confirmBotUpdatesInTransaction(sql, input, resolveRateLimit(this.env, "botRead"), nowMs),
      (result) => botEffects(result.status),
    );
    if (confirmed.status !== "ok") {
      return confirmed;
    }
    const wait = this.botWaits.start(confirmed.botId, input.waitMs);
    try {
      // Once more when the wait is over: the cursor passes what the bot may not read, so it must not
      // come from a look before its maker let it read more.
      for (let waiting = true; ; waiting = await wait.next()) {
        const result = await this.runner.run((sql) => readBotUpdatesInTransaction(sql, input.keyHash));
        if (result.status !== "ok" || result.messages.length > 0 || !waiting) {
          return result;
        }
      }
    } finally {
      wait.end();
    }
  }

  async getBotThread(input: { keyHash: string; messageId: string }): Promise<ReadBotThreadResult> {
    return this.runner.run(
      (sql, nowMs) =>
        readBotThreadInTransaction(sql, input, resolveRateLimit(this.env, "botRead"), nowMs),
      (result) => botEffects(result.status),
    );
  }

  async listBotChannels(input: { keyHash: string }): Promise<ListBotChannelsResult> {
    return this.runner.run((sql) => listBotChannelsInTransaction(sql, input));
  }

  async sendBotMessage(
    input: SendBotMessageInput & { conversationId: string },
  ): Promise<SendBotMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        sendBotMessageInTransaction(sql, input, resolveRateLimit(this.env, "botPost"), nowMs),
      (result) =>
        botEffects(
          result.status,
          ...(result.status === "created"
            ? [{ kind: "message.created" as const, input: { message: result.message } }]
            : []),
        ),
    );
  }

  async sendBotReply(
    input: SendBotMessageInput & { threadMessageId: string },
  ): Promise<SendBotReplyResult> {
    return this.runner.run(
      (sql, nowMs) =>
        sendBotReplyInTransaction(sql, input, resolveRateLimit(this.env, "botPost"), nowMs),
      (result) =>
        botEffects(
          result.status,
          ...(result.status === "created"
            ? [
                {
                  kind: "reply.created" as const,
                  input: { message: result.message, rootThread: result.thread },
                },
              ]
            : []),
        ),
    );
  }

  async addBotReaction(input: BotReactionInput): Promise<AddReactionResult | { status: "unknown_key" }> {
    return this.runner.run(
      (sql, nowMs) =>
        addBotReactionInTransaction(sql, input, resolveRateLimit(this.env, "reactionToggle"), nowMs),
      reactionEffects,
    );
  }

  async removeBotReaction(
    input: BotReactionInput,
  ): Promise<RemoveReactionResult | { status: "unknown_key" }> {
    return this.runner.run(
      (sql, nowMs) =>
        removeBotReactionInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "reactionToggle"),
          nowMs,
        ),
      reactionEffects,
    );
  }

  /** Lists a Channel's webhooks, without their addresses. */
  async listWebhooks(input: ChannelRefInput): Promise<ListWebhooksResult> {
    return this.runner.run((sql) => listWebhooksInTransaction(sql, input));
  }

  async listSlackImports(actingUserId: string): Promise<ListSlackImportsResult> {
    return this.runner.run((sql) => listSlackImports(sql, actingUserId));
  }

  async startSlackImport(
    input: SlackImportRef & { source: string },
  ): Promise<StartSlackImportResult | RateLimited> {
    return this.changeSlackImport(input, (sql, nowMs) => startSlackImport(sql, input, nowMs));
  }

  async addSlackPeople(
    input: SlackImportRef & { people: SlackPerson[] },
  ): Promise<AddToSlackImportResult | RateLimited> {
    const newUserId = (): string => generateId(IMPORTED_PERSON_ID_PREFIX);
    return this.changeSlackImport(input, (sql, nowMs) =>
      addSlackPeople(sql, { ...input, newUserId }, nowMs),
    );
  }

  async addSlackChannels(
    input: SlackImportRef & { channels: SlackChannel[] },
  ): Promise<AddToSlackImportResult | RateLimited> {
    const newConversationId = (): string => generateId("cnv");
    const channelCreateLimit = resolveRateLimit(this.env, "channelCreate");
    return this.changeSlackImport(input, (sql, nowMs) =>
      addSlackChannels(sql, { ...input, newConversationId, channelCreateLimit }, nowMs),
    );
  }

  async addSlackMessages(
    input: SlackImportRef & { channel: string; messages: SlackMessage[] },
  ): Promise<AddSlackMessagesResult | RateLimited> {
    return this.changeSlackImport(input, (sql, nowMs) => addSlackMessages(sql, input, nowMs));
  }

  async publishSlackImport(input: SlackImportRef): Promise<PublishSlackImportResult | RateLimited> {
    return this.changeSlackImport(input, (sql, nowMs) => publishSlackImport(sql, input, nowMs));
  }

  async removeSlackImport(input: SlackImportRef): Promise<RemoveSlackImportResult | RateLimited> {
    return this.changeSlackImport(input, (sql) => removeSlackImport(sql, input));
  }

  /** Counts the request, and tells the people who see a Channel from now on, or no longer do. */
  private changeSlackImport<
    Result extends {
      status: string;
      changes?: SlackChannelChange[];
      tookSlugFrom?: string[];
    },
  >(
    { actingUserId }: SlackImportRef,
    change: (sql: SqlStorage, nowMs: number) => Result,
  ): Promise<Result | RateLimited> {
    return this.runner.run<Result | RateLimited>(
      (sql, nowMs) =>
        this.limited(sql, "slackImport", actingUserId, nowMs, () => change(sql, nowMs)),
      (result) => ({
        ...PRUNE_RATE_LIMIT_BUCKETS,
        publishRealtime:
          "changes" in result
            ? [
                ...(result.changes ?? []).map(({ conversationId, userIds }) => ({
                  kind: "conversation.updated" as const,
                  conversationId,
                  affectedUserIds: userIds,
                })),
                ...(result.tookSlugFrom ?? []).map(conversationUpdated),
              ]
            : undefined,
      }),
    );
  }

  async createWebhook(input: CreateWebhookInput): Promise<CreateWebhookResult> {
    return this.runner.run(
      (sql, nowMs) => createWebhookInTransaction(sql, input, this.webhookWriteLimit(), nowMs),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  async replaceWebhookAddress(input: ReplaceWebhookAddressInput): Promise<WriteWebhookResult> {
    return this.runner.run(
      (sql, nowMs) =>
        replaceWebhookAddressInTransaction(sql, input, this.webhookWriteLimit(), nowMs),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  async deleteWebhook(input: ContentRefInput): Promise<WriteWebhookResult> {
    return this.runner.run(
      (sql, nowMs) => deleteWebhookInTransaction(sql, input, this.webhookWriteLimit(), nowMs),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  private webhookWriteLimit(): RateLimitConfig {
    return resolveRateLimit(this.env, "webhookWrite");
  }

  /** Whether a post to a webhook's address may go on, asked before its body is read. */
  async admitWebhookPost(input: AdmitWebhookPostInput): Promise<AdmitWebhookPostResult> {
    return this.runner.run(
      (sql, nowMs) =>
        admitWebhookPostInTransaction(
          sql,
          input,
          {
            post: resolveRateLimit(this.env, "webhookPost"),
            unknown: resolveRateLimit(this.env, "webhookUnknown"),
          },
          nowMs,
        ),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Posts what a tool sent to a webhook's address, and shows it to the Channel. */
  async postWebhookMessage(input: PostWebhookMessageInput): Promise<PostWebhookMessageResult> {
    return this.runner.run(
      (sql, nowMs) => postWebhookMessageInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "created"
          ? { publishRealtime: [{ kind: "message.created", input: { message: result.message } }] }
          : undefined,
    );
  }

  /** Lists main-timeline root Messages newest-first for a Conversation member. */
  async listMessages(input: ListMessagesInput): Promise<ListMessagesResult> {
    return this.runner.run((sql) => listMessagesInTransaction(sql, input));
  }

  /**
   * Executes one rate-limited, ADR-0003-scoped full-text Search page inside
   * the Workspace DO SQLite transaction.
   */
  async searchMessages(input: SearchMessagesInput): Promise<SearchMessagesResult> {
    return this.runner.run(
      (sql, nowMs) =>
        searchMessagesInTransaction(sql, input, resolveRateLimit(this.env, "search"), nowMs),
      (result) => (result.status === "forbidden" ? undefined : { maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Reads one Thread page (root Message with Thread metadata plus Replies) for
   * a Conversation member. Access and root validity are re-checked inside the
   * transaction.
   */
  async getThread(input: GetThreadInput): Promise<GetThreadResult> {
    return this.runner.run((sql) => getThreadInTransaction(sql, input));
  }

  /**
   * Atomically assigns the next per-Conversation sequence and stores a root
   * Message, or returns the original Message for an idempotent retry. Message
   * bodies and client keys are never logged or echoed in errors.
   */
  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        sendMessageInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "messageSend"),
          nowMs,
          () => readOnlineUserIds(this.ctx, sql, nowMs),
        ),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "created"
                  ? [{ kind: "message.created", input: { message: result.message } }]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically edits a Message in place as its author (rejecting non-authors,
   * Tombstones, and lost Conversation access), then publishes `message.updated`
   * and any Mention-affected read-state updates in one snapshot pass. Message
   * bodies are never logged. An idempotent edit produces one event per
   * successful request.
   */
  async editMessage(input: EditMessageInput): Promise<EditMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        editMessageInTransaction(sql, input, resolveRateLimit(this.env, "messageEdit"), nowMs),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "edited"
                  ? [
                      {
                        kind: "message.edited",
                        input: {
                          message: result.message,
                          rootThread: result.rootThread,
                          mentionChanges: result.mentionChanges,
                        },
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically Tombstones a Message in place (author, or Admin for a public
   * Channel Message), then publishes `message.deleted` and affected read-state
   * updates and awaits R2 Attachment cleanup. Deleting a Reply delivers the
   * root's updated Thread summary so counts and last-reply metadata can
   * decrease everywhere; deleting a root keeps its Replies and Thread
   * readable. Message bodies are never logged.
   */
  async deleteMessage(input: DeleteMessageInput): Promise<DeleteMessageResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "messageDelete", input.actingUserId, nowMs, () =>
          deleteMessageInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "deleted"
          ? {
              publishRealtime: [
                {
                  kind: "message.deleted",
                  input: {
                    message: result.message,
                    rootThread: result.rootThread,
                    removedMentionUserIds: result.removedMentionUserIds,
                    unpinnedPinCount: result.unpinnedPinCount,
                  },
                },
              ],
              // Metadata was removed and R2 object keys were queued in the Tombstone
              // transaction; remove the bytes immediately when R2 is healthy, and keep
              // retrying via the alarm if any delete fails.
              maintenance: "run_maintenance",
            }
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  async voteInPoll(input: {
    actingUserId: string;
    messageId: string;
    options: readonly number[];
  }): Promise<PollChangeResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "reactionToggle", input.actingUserId, nowMs, () =>
          voteInPollInTransaction(sql, input, nowMs),
        ),
      pollEffects,
    );
  }

  async closePoll(input: {
    actingUserId: string;
    messageId: string;
  }): Promise<PollChangeResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "reactionToggle", input.actingUserId, nowMs, () =>
          closePollInTransaction(sql, input, nowMs),
        ),
      pollEffects,
    );
  }

  /**
   * Atomically adds the acting Member's Reaction for one Unicode emoji on a
   * non-Tombstone Message, re-checking Conversation access and rejecting
   * Tombstones, then publishes `reaction.updated` to currently authorized
   * Conversation sockets only when the tuple actually changed. Idempotent
   * no-ops emit no event.
   */
  async addReaction(input: AddReactionInput): Promise<AddReactionResult> {
    return this.runner.run(
      (sql, nowMs) =>
        addReactionInTransaction(sql, input, resolveRateLimit(this.env, "reactionToggle"), nowMs),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "ok" && result.changed
                  ? [
                      {
                        kind: "reaction.updated",
                        conversationId: result.message.conversationId,
                        messageId: result.message.id,
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically removes only the acting Member's own Reaction tuple for one
   * emoji on a non-Tombstone Message, then publishes `reaction.updated` to
   * currently authorized Conversation sockets only when a row was removed.
   * Removing an absent own Reaction is an idempotent no-op with no event, and
   * Admins cannot remove other Members' Reactions.
   */
  async removeReaction(input: RemoveReactionInput): Promise<RemoveReactionResult> {
    return this.runner.run(
      (sql, nowMs) =>
        removeReactionInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "reactionToggle"),
          nowMs,
        ),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "ok" && result.changed
                  ? [
                      {
                        kind: "reaction.updated",
                        conversationId: result.message.conversationId,
                        messageId: result.message.id,
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically validates the Thread root, assigns the next per-Conversation
   * sequence, stores a Reply, and returns the canonical Reply plus the root's
   * updated Thread summary. A compatible retry returns the original Reply
   * (`replayed`) without consuming a sequence or emitting another event.
   */
  async sendReply(input: SendReplyInput): Promise<SendReplyResult> {
    return this.runner.run(
      (sql, nowMs) =>
        sendReplyInTransaction(sql, input, resolveRateLimit(this.env, "messageSend"), nowMs),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "created"
                  ? [
                      {
                        kind: "reply.created",
                        input: {
                          message: result.message,
                          rootThread: result.thread,
                        },
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Atomically sends a DM Message, creating the DM Conversation with its fixed
   * participants and its sequence-1 first Message when these people have none
   * yet, or returning the original result for an idempotent retry. Message
   * bodies and client keys are never logged or echoed in errors.
   */
  async sendDirectMessage(input: SendDirectMessageInput): Promise<SendDirectMessageResult> {
    return this.runner.run(
      (sql, nowMs) =>
        sendDirectMessageInTransaction(
          sql,
          input,
          resolveRateLimit(this.env, "messageSend"),
          nowMs,
        ),
      (result) =>
        result.status === "forbidden"
          ? undefined
          : {
              publishRealtime:
                result.status === "created"
                  ? [
                      {
                        kind: "message.created",
                        input: {
                          message: result.message,
                          createdConversationUserIds: result.createdConversation
                            ? [input.actingUserId, ...input.recipientUserIds]
                            : undefined,
                        },
                      },
                    ]
                  : undefined,
              maintenance: "ensure_alarm",
            },
    );
  }

  /**
   * Idempotently joins a public Channel; refuses `#general` and non-member
   * private joins. A newly joined Member's sockets receive their updated
   * Conversation summary, and the Channel's members hear that its list changed.
   */
  async joinChannel(input: JoinChannelInput): Promise<JoinChannelResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "channelMembership", input.actingUserId, nowMs, () =>
          joinChannelInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "joined" && result.changed
          ? channelMembershipEffects(input.channelId, input.actingUserId)
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Idempotently leaves a Channel; refuses `#general` and non-member private
   * leaves. A leaving Member's sockets receive a removal event so their sidebar
   * drops the Conversation, and the remaining members hear that its list changed.
   */
  async leaveChannel(input: LeaveChannelInput): Promise<LeaveChannelResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "channelMembership", input.actingUserId, nowMs, () =>
          leaveChannelInTransaction(sql, input),
        ),
      (result) =>
        result.status === "left" && result.changed
          ? channelMembershipEffects(input.channelId, input.actingUserId)
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Lists the active Members of a Channel for a Channel member. */
  async listChannelMembers(input: ListChannelMembersInput): Promise<ListChannelMembersResult> {
    return this.runner.run((sql) => listChannelMembersInTransaction(sql, input));
  }

  /**
   * Idempotently adds an active Member to a Channel for a Channel member. A
   * newly added Member's sockets receive their updated Conversation summary so
   * the Channel appears in their sidebar live, and the Channel's members hear
   * that its list changed.
   */
  async addChannelMember(
    input: AddChannelMemberInput,
  ): Promise<AddChannelMemberResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "channelMembership", input.actingUserId, nowMs, () =>
          addChannelMemberInTransaction(sql, input, nowMs),
        ),
      (result) =>
        result.status === "added" && result.changed
          ? channelMembershipEffects(input.channelId, input.targetUserId)
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Idempotently removes a Member from a Channel for a Channel member. A
   * removed Member's sockets receive a removal event so their sidebar drops the
   * Conversation and any open Channel view moves to its access-lost state. The
   * remaining members hear that the Channel's list changed.
   */
  async removeChannelMember(
    input: RemoveChannelMemberInput,
  ): Promise<RemoveChannelMemberResult | RateLimited> {
    return this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "channelMembership", input.actingUserId, nowMs, () =>
          removeChannelMemberInTransaction(sql, input),
        ),
      (result) =>
        result.status === "removed" && result.removed
          ? channelMembershipEffects(input.channelId, input.targetUserId)
          : PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /**
   * Atomically re-checks Admin authority and the Admin's member-mutation
   * throttle, enforces the last-active-Admin invariant, and updates a
   * Membership's role and/or status. Deactivation revokes the User's sessions
   * and pending reset links and removes them from private Channels in the
   * same transaction; reactivation ensures `#general` membership only. Either
   * way, the members of every Channel whose list changed hear about it.
   */
  async updateMember(input: UpdateMemberInput): Promise<UpdateMemberResult> {
    return this.runner.run(
      (sql, nowMs) => updateMemberInTransaction(sql, input, nowMs),
      (result) => ({
        // Deactivation revokes every session for the Member and closes all their
        // connections; reconnection is blocked because the session and Membership
        // are no longer active.
        closeSockets:
          result.status === "updated" && result.member.status === "deactivated"
            ? [
                {
                  kind: "user",
                  userId: input.targetUserId,
                  reason: REALTIME_CLOSE_REASONS.membershipDeactivated,
                },
              ]
            : undefined,
        publishRealtime:
          result.status === "updated"
            ? [
                ...result.changedChannelIds.map((channelId) => ({
                  kind: "channel-members.updated" as const,
                  channelId,
                })),
                ...result.endedResetUserIds.map((userId) => ({
                  kind: "admin-reset.updated" as const,
                  userId,
                  reset: null,
                })),
                ...(result.clearedCustomStatus
                  ? [
                      {
                        kind: "user.updated" as const,
                        user: {
                          id: result.member.id,
                          handle: result.member.handle,
                          displayName: result.member.displayName,
                          avatar: result.member.avatar,
                        },
                      },
                    ]
                  : []),
              ]
            : undefined,
        maintenance: "ensure_alarm",
      }),
    );
  }

  /** Atomically re-checks Admin authority and throttling, then renames the Workspace. */
  async renameWorkspace(input: RenameWorkspaceInput): Promise<RenameWorkspaceResult> {
    return this.runner.run(
      (sql, nowMs) => renameWorkspaceInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically re-checks Admin authority and the Admin's member-mutation
   * throttle, enforces that the target Member is active, revokes any older
   * pending reset link for that Member, and stores a new hashed reset link.
   * The Member's own open tabs are told who made it.
   */
  async createPasswordReset(input: CreatePasswordResetInput): Promise<CreatePasswordResetResult> {
    return this.changeResetLinks(input.targetUserId, "created", (sql, nowMs) =>
      createPasswordResetInTransaction(sql, input, nowMs),
    );
  }

  /**
   * Runs one change to a Member's reset links and, when it ends as `changed`,
   * tells that Member's own open tabs which Admin-made link is pending now.
   */
  private async changeResetLinks<T extends { status: string }>(
    userId: string,
    changed: T["status"],
    change: (sql: SqlStorage, nowMs: number) => T,
  ): Promise<T> {
    const { result } = await this.runner.run(
      (sql, nowMs) => ({
        result: change(sql, nowMs),
        reset: readAdminResetNoticeInTransaction(sql, userId, nowMs),
      }),
      ({ result, reset }) => ({
        publishRealtime:
          result.status === changed ? [{ kind: "admin-reset.updated", userId, reset }] : undefined,
        maintenance: "ensure_alarm",
      }),
    );
    return result;
  }

  /** The pending reset link an Admin made for this Member, for their own warning. */
  async readAdminResetNotice(userId: string): Promise<AdminResetNotice | null> {
    return this.runner.run((sql, nowMs) => readAdminResetNoticeInTransaction(sql, userId, nowMs));
  }

  /** Cancels the pending reset link an Admin made for the acting Member, and clears their warning. */
  async cancelOwnAdminReset(input: CancelOwnAdminResetInput): Promise<CancelOwnAdminResetResult> {
    return this.changeResetLinks(input.userId, "cancelled", (sql, nowMs) =>
      cancelOwnAdminResetInTransaction(sql, input, nowMs),
    );
  }

  /** Atomically re-checks Admin authority and throttling, then cancels one pending reset link. */
  async cancelPasswordReset(input: CancelPasswordResetInput): Promise<CancelPasswordResetResult> {
    return this.changeResetLinks(input.targetUserId, "cancelled", (sql, nowMs) =>
      cancelPasswordResetInTransaction(sql, input, nowMs),
    );
  }

  /**
   * Atomically consumes an inspection throttle attempt and returns bound
   * Member email, Workspace name, and expiry only for a valid pending reset.
   */
  async inspectPasswordReset(input: InspectPasswordResetInput): Promise<InspectPasswordResetResult> {
    return this.runner.run(
      (sql, nowMs) => inspectPasswordResetInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically consumes an acceptance attempt and checks the pending reset
   * link and active Membership before the Worker spends KDF work.
   */
  async beginPasswordResetAccept(
    input: BeginPasswordResetAcceptInput,
  ): Promise<BeginPasswordResetAcceptResult> {
    return this.runner.run(
      (sql, nowMs) => beginPasswordResetAcceptInTransaction(sql, input, nowMs),
      () => ({ maintenance: "ensure_alarm" }),
    );
  }

  /**
   * Atomically installs the new salted password hash, consumes the reset link,
   * and revokes every session for the User.
   */
  async completePasswordResetAccept(
    input: CompletePasswordResetAcceptInput,
  ): Promise<CompletePasswordResetAcceptResult> {
    return this.runner.run(
      (sql, nowMs) => completePasswordResetAcceptInTransaction(sql, input, nowMs),
      (result) =>
        result.status === "changed"
          ? {
              // Accepting a reset revokes every session for the Member.
              closeSockets: [{ kind: "user", userId: result.userId }],
              maintenance: "ensure_alarm",
            }
          : undefined,
    );
  }

  /** Health RPC used by GET /api/health; never returns sensitive details. */
  async health(): Promise<WorkspaceHealth> {
    this.migrate();
    const storage = await this.runner.run((sql) => {
      const probe = sql.exec<{ ok: number }>("SELECT 1 AS ok").one();
      const versionRow = sql
        .exec<{ version: number }>(
          "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
        )
        .one();
      return Number(probe.ok) === 1 && Number(versionRow.version) === LATEST_SCHEMA_VERSION;
    });
    return {
      workspace: true,
      storage,
      files: await this.probeFilesBinding(),
    };
  }

  /**
   * Checks the R2 `FILES` binding with a minimal non-mutating `head` of the
   * sentinel key. A missing object is healthy (the binding answered); any
   * binding or transport failure marks the check unhealthy and logs only a
   * safe error event. `head` is cheap enough for Caddy's active checks.
   */
  private async probeFilesBinding(): Promise<boolean> {
    const result = await probeAttachmentStorage(this.env.FILES);
    if (!result.ok) {
      logHealthCheckFailure(result.error, "files");
      return false;
    }
    return true;
  }

  /**
   * Creates uploader-owned pending Attachment metadata with a pending expiry.
   * The Worker creates this before streaming bytes to R2 so an interrupted
   * upload is still tracked by expiry cleanup, and schedules the maintenance
   * alarm for the sweep cadence.
   */
  async createPendingAttachment(
    input: CreatePendingAttachmentInput,
  ): Promise<CreatePendingAttachmentResult> {
    const result = await this.runner.run(
      (sql, nowMs) =>
        createPendingAttachmentInTransaction(
          sql,
          input,
          {
            pendingTtlSeconds: resolveAttachmentPendingTtlSeconds(this.env),
            uploadRateLimit: resolveRateLimit(this.env, "attachmentUpload"),
            quotas: resolveAttachmentQuotas(this.env),
          },
          nowMs,
        ),
      (result) => (result.status !== "forbidden" ? { maintenance: "ensure_alarm" } : undefined),
    );
    if (result.status === "workspace_quota_exceeded") {
      this.logStorageQuotaReached("attachment");
    }
    return result;
  }

  /** Records that a pending Attachment's bytes are in R2, so a Message may claim it. */
  async markAttachmentStored(input: MarkAttachmentStoredInput): Promise<MarkAttachmentStoredResult> {
    return this.runner.run((sql) => markAttachmentStoredInTransaction(sql, input));
  }

  /** Counts the attempt and reserves the preview of a photo, before the body is read. */
  async beginAttachmentPreview(
    input: AttachmentPreviewUpload & { byteSize: number },
  ): Promise<BeginAttachmentPreviewResult | RateLimited> {
    const result = await this.runner.run(
      (sql, nowMs) =>
        this.limited(sql, "attachmentPreviewUpload", input.userId, nowMs, () =>
          beginAttachmentPreviewInTransaction(sql, input, this.pictureLimits(), nowMs),
        ),
      () => ({ maintenance: "ensure_alarm" }),
    );
    if (result.status === "workspace_storage_quota_exceeded") {
      this.logStorageQuotaReached("attachment_preview");
    }
    return result;
  }

  /** Completes a reserved preview. Nobody hears of it, because its photo is not sent yet. */
  async addAttachmentPreview(input: AddAttachmentPreviewInput): Promise<AddAttachmentPreviewResult> {
    return this.runner.run(
      (sql, nowMs) => addAttachmentPreviewInTransaction(sql, input, nowMs),
      (result) => (result.status === "added" ? undefined : { maintenance: "run_maintenance" }),
    );
  }

  /**
   * Discards an unclaimed pending Attachment after a failed upload: removes
   * metadata, queues the R2 key for deletion, and runs immediate cleanup with
   * alarm retry on failure.
   */
  async discardPendingAttachment(
    input: DiscardPendingAttachmentInput,
  ): Promise<DiscardPendingAttachmentResult> {
    return this.runner.run(
      (sql, nowMs) => discardPendingAttachmentInTransaction(sql, input, nowMs),
      (result) => (result.status === "discarded" ? { maintenance: "run_maintenance" } : undefined),
    );
  }

  /**
   * Authorizes an Attachment download against current Conversation access and
   * live Message state. Every unavailable case (pending, expired, deleted,
   * unknown, inaccessible) returns `not_found` without leaking existence.
   */
  async resolveAttachmentDownload(
    input: ResolveAttachmentDownloadInput,
  ): Promise<ResolveAttachmentDownloadResult> {
    return this.runner.run((sql) => resolveAttachmentDownloadInTransaction(sql, input));
  }

  /** The public key browsers subscribe with. Makes the server's key pair on first use. */
  async pushPublicKey(): Promise<string> {
    const existing = await this.runner.run((sql) => readVapidKeys(sql));
    if (existing !== null) {
      return existing.publicKey;
    }
    const generated = await generateVapidKeys();
    // Concurrent first calls each generate a pair; the first one stored wins.
    const stored = await this.runner.run((sql, nowMs) => storeVapidKeys(sql, generated, nowMs));
    return stored.publicKey;
  }

  /** Registers the device a session receives push notifications on. */
  async savePushSubscription(
    input: SavePushSubscriptionInput & { readonly actingUserId: string },
  ): Promise<{ status: "ok" } | RateLimited> {
    return this.runner.run<{ status: "ok" } | RateLimited>(
      (sql, nowMs) =>
        this.limited(sql, "pushSubscription", input.actingUserId, nowMs, () => {
          savePushSubscriptionInTransaction(sql, input, nowMs);
          return { status: "ok" };
        }),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Stops push notifications to a session's device. */
  async removePushSubscription(input: {
    readonly actingUserId: string;
    readonly sessionId: string;
  }): Promise<{ status: "ok" } | RateLimited> {
    return this.runner.run<{ status: "ok" } | RateLimited>(
      (sql, nowMs) =>
        this.limited(sql, "pushSubscription", input.actingUserId, nowMs, () => {
          removePushSubscriptionInTransaction(sql, input.sessionId);
          return { status: "ok" };
        }),
      () => PRUNE_RATE_LIMIT_BUCKETS,
    );
  }

  /** Drops devices whose push service answered that they no longer exist. */
  async forgetPushEndpoints(input: { endpoints: readonly string[] }): Promise<void> {
    await this.runner.run((sql) => forgetPushEndpointsInTransaction(sql, input.endpoints));
  }

  /** Which devices a new Message should reach now, and what to tell them; null for none. */
  async planMessagePush(input: { messageId: string }): Promise<MessagePushPlan | null> {
    return this.runner.run((sql, nowMs) => planMessagePushInTransaction(sql, input.messageId, nowMs));
  }

  /** Authorizes one test push. It counts against the Member's Message send limit. */
  async beginPushTest(input: { userId: string; sessionId: string }): Promise<BeginPushTestResult> {
    return this.runner.run<BeginPushTestResult>(
      (sql, nowMs) => {
        const keys = readVapidKeys(sql);
        const target = readPushTarget(sql, input.sessionId);
        if (keys === null || target === null) {
          return { status: "not_subscribed" };
        }
        const limit = consumeRateLimit(
          sql,
          {
            bucket: messageSendRateLimitBucket(input.userId),
            ...resolveRateLimit(this.env, "messageSend"),
          },
          nowMs,
        );
        return limit.allowed
          ? {
              status: "ok",
              keys,
              target,
              alertsOff:
                alertsOffUntil(readAlertSettingsInTransaction(sql, input.userId), nowMs) !== null,
            }
          : { status: "rate_limited", retryAfterSeconds: limit.retryAfterSeconds };
      },
      () => ({ maintenance: "ensure_alarm" }),
    );
  }
}
