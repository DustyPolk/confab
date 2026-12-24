import { attachRolledSessionCookie } from "./auth/session";
import { resolveCookieSecure } from "./config";
import type { Env } from "./env";
import {
  authenticateAdminContext,
  authenticateBotContext,
  authenticateMemberContext,
  notFoundResponse,
  type AuthContext,
} from "./http";
import { createRouter, defineRoutes } from "./router";
import {
  handleAttachmentDownload,
  handleAttachmentPreviewDownload,
  handleAttachmentPreviewUpload,
  handleAttachmentUpload,
} from "./routes/attachments";
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMeGet,
  handleAuthMePatch,
  handleAvatarDownload,
  handleAvatarRemove,
  handleAvatarUpload,
  handleChangePassword,
} from "./routes/auth";
import {
  handleChannelCreate,
  handleChannelJoin,
  handleChannelLeave,
  handleChannelMemberAdd,
  handleChannelMemberRemove,
  handleChannelMembersList,
  handleChannelArchive,
  handleChannelNamePatch,
  handleChannelRestore,
  handleChannelTopicPatch,
  handleChannelsList,
  handleConversationFavoritePut,
  handleConversationNotificationPreferencePut,
  handleConversationPinAdd,
  handleConversationPinRemove,
  handleConversationPinsList,
  handleConversationRead,
  handleConversationUnread,
  handleConversationsList,
  handleMentionsList,
  handleSearch,
  handleThreadRead,
  handleThreadUnread,
} from "./routes/conversations";
import {
  handleAdminInviteCreate,
  handleAdminInviteResend,
  handleAdminInviteRevoke,
  handleAdminInvitesList,
  handleInviteAccept,
  handleInviteInspect,
  handleAdminResetCancel,
  handleAdminResetNoticeGet,
  handlePasswordResetAccept,
  handlePasswordResetInspect,
} from "./routes/invites";
import {
  handleConversationMessageSend,
  handleConversationMessagesList,
  handleConversationThreadGet,
  handleConversationThreadReplySend,
  handleDirectMessageSend,
  handleGroupDirectMessageSend,
  handleMessageDelete,
  handleMessageEdit,
  handleMessageReactionAdd,
  handleMessageReactionRemove,
} from "./routes/messages";
import {
  handleLaterIds,
  handleLaterList,
  handleLaterRemove,
  handleLaterSave,
} from "./routes/later-list";
import {
  handleMessageSchedule,
  handleScheduledMessageCancel,
  handleScheduledMessageCounts,
  handleScheduledMessageEdit,
  handleScheduledMessageList,
  handleScheduledMessageSend,
} from "./routes/scheduled-messages";
import { handleLinkPreviewPicture, handleLinkPreviewRemove } from "./routes/link-previews";
import { handlePollClose, handlePollVote } from "./routes/polls";
import {
  handleCustomEmojiAdd,
  handleCustomEmojiList,
  handleCustomEmojiPicture,
  handleCustomEmojiRemove,
} from "./routes/custom-emoji";
import {
  handleCustomStatusClear,
  handleCustomStatusList,
  handleCustomStatusSet,
} from "./routes/custom-status";
import {
  handleAlertSettingsGet,
  handleAlertsOn,
  handlePauseStart,
  handleQuietHoursRemove,
  handleQuietHoursSet,
} from "./routes/alert-settings";
import { handleThreadList } from "./routes/thread-list";
import { handleOpening } from "./routes/opening";
import { handlePasswordResetRequest } from "./routes/password-reset-request";
import { BACKUP_STATUS_POST_PATH, handleAdminBackupStatus, handleBackupStatusPost } from "./routes/backup-status";
import {
  handleProjectCreate,
  handleProjectDelete,
  handleProjectGet,
  handleChartCreate,
  handleChartDelete,
  handleChartUpdate,
  handleProjectRename,
  handleProjectsList,
  handleTaskCreate,
  handleTaskDelete,
  handleTaskUpdate,
} from "./routes/projects";
import {
  handlePushConfigGet,
  handlePushSubscriptionDelete,
  handlePushSubscriptionPut,
  handlePushTest,
} from "./routes/push";
import {
  handleNoteCreate,
  handleNoteDelete,
  handleNoteGet,
  handleNoteRename,
  handleNoteSave,
  handleNotesList,
} from "./routes/notes";
import {
  handleWhiteboardCreate,
  handleWhiteboardDelete,
  handleWhiteboardGet,
  handleWhiteboardRename,
  handleWhiteboardSave,
  handleWhiteboardsList,
} from "./routes/whiteboards";
import {
  handleWebhookAddressReplace,
  handleWebhookCreate,
  handleWebhookDelete,
  handleWebhookPost,
  handleWebhooksList,
} from "./routes/webhooks";
import {
  handleSlackChannelsAdd,
  handleSlackImportPublish,
  handleSlackImportRemove,
  handleSlackImportStart,
  handleSlackImportsList,
  handleSlackMessagesAdd,
  handleSlackPeopleAdd,
} from "./routes/slack-import";
import { handleBotThreadGet, handleBotUpdates } from "./routes/bot-reading";
import {
  handleAdminBotStop,
  handleAdminBotsList,
  handleBotChannelsList,
  handleBotCreate,
  handleBotKeyReplace,
  handleBotMessageSend,
  handleBotReactionAdd,
  handleBotReactionRemove,
  handleBotReplySend,
  handleBotReadsSet,
  handleBotStop,
  handleBotsList,
} from "./routes/bots";
import { handleSessionEnd, handleSessionsList } from "./routes/sessions";
import { handleHealth, handleRealtime } from "./routes/system";
import {
  handleTwoFactorConfirm,
  handleTwoFactorGet,
  handleTwoFactorNoticesDismiss,
  handleTwoFactorOff,
  handleTwoFactorStart,
} from "./routes/two-factor";
import {
  handleAdminEmailTest,
  handleAdminMemberPasswordReset,
  handleAdminMemberPasswordResetCancel,
  handleAdminMemberUpdate,
  handleAdminMembersList,
  handleMembersList,
  handleSetupComplete,
  handleSetupStatus,
  handleWorkspaceGet,
  handleWorkspacePatch,
} from "./routes/workspace";
import { handleSpaAsset, handleStaticAsset } from "./static-assets";

export const API_ROUTES = defineRoutes<Env, ExecutionContext, AuthContext>((r) => [
  // Deployment health
  r.public("GET", "/api/health", handleHealth),

  // Opening Confab
  r.public("GET", "/api/opening", handleOpening),

  // Setup, Workspace & Members
  r.public("GET", "/api/setup", handleSetupStatus),
  r.public("POST", "/api/setup", handleSetupComplete),
  r.member("GET", "/api/workspace", handleWorkspaceGet),
  r.admin("PATCH", "/api/workspace", handleWorkspacePatch),
  r.member("GET", "/api/members", handleMembersList),
  r.admin("POST", "/api/admin/email/test", handleAdminEmailTest),
  r.admin("GET", "/api/admin/backup-status", handleAdminBackupStatus),
  r.admin("GET", "/api/admin/members", handleAdminMembersList),
  r.admin("PATCH", "/api/admin/members/:userId", handleAdminMemberUpdate),
  r.admin("POST", "/api/admin/members/:userId/password-resets", handleAdminMemberPasswordReset),
  r.admin(
    "DELETE",
    "/api/admin/members/:userId/password-resets/:resetId",
    handleAdminMemberPasswordResetCancel,
  ),

  // Auth, Profile & Avatars
  r.public("POST", "/api/auth/login", handleAuthLogin),
  r.member("POST", "/api/auth/logout", handleAuthLogout),
  r.member("GET", "/api/auth/me", handleAuthMeGet),
  r.member("PATCH", "/api/auth/me", handleAuthMePatch),
  r.member("POST", "/api/auth/me/password", handleChangePassword),
  r.member("GET", "/api/auth/sessions", handleSessionsList),
  r.member("DELETE", "/api/auth/sessions/:sessionId", handleSessionEnd),
  r.member("GET", "/api/auth/me/two-factor", handleTwoFactorGet),
  r.member("POST", "/api/auth/me/two-factor", handleTwoFactorStart),
  r.member("POST", "/api/auth/me/two-factor/confirm", handleTwoFactorConfirm),
  r.member("POST", "/api/auth/me/two-factor/off", handleTwoFactorOff),
  r.member("POST", "/api/auth/me/two-factor/notices", handleTwoFactorNoticesDismiss),
  r.member("PUT", "/api/auth/me/avatar", handleAvatarUpload),
  r.member("DELETE", "/api/auth/me/avatar", handleAvatarRemove),
  r.member("GET", "/api/avatars/:avatarId", handleAvatarDownload),
  r.member("GET", "/api/link-previews/:previewId", handleLinkPreviewPicture),
  r.member("GET", "/api/custom-emoji", handleCustomEmojiList),
  r.member("POST", "/api/custom-emoji", handleCustomEmojiAdd),
  r.member("GET", "/api/custom-emoji/:emojiId", handleCustomEmojiPicture),
  r.member("DELETE", "/api/custom-emoji/:emojiId", handleCustomEmojiRemove),
  r.member("GET", "/api/custom-statuses", handleCustomStatusList),
  r.member("PUT", "/api/auth/me/custom-status", handleCustomStatusSet),
  r.member("DELETE", "/api/auth/me/custom-status", handleCustomStatusClear),
  r.member("GET", "/api/auth/me/alert-settings", handleAlertSettingsGet),
  r.member("PUT", "/api/auth/me/quiet-hours", handleQuietHoursSet),
  r.member("DELETE", "/api/auth/me/quiet-hours", handleQuietHoursRemove),
  r.member("PUT", "/api/auth/me/pause", handlePauseStart),
  r.member("DELETE", "/api/auth/me/pause", handleAlertsOn),

  // Invites & Password Resets
  r.public("POST", "/api/invites/inspect", handleInviteInspect),
  r.public("POST", "/api/invites/accept", handleInviteAccept),
  r.public("POST", "/api/password-resets/request", handlePasswordResetRequest),
  r.public("POST", "/api/password-resets/inspect", handlePasswordResetInspect),
  r.public("POST", "/api/password-resets/accept", handlePasswordResetAccept),
  r.member("GET", "/api/auth/me/admin-reset", handleAdminResetNoticeGet),
  r.member("DELETE", "/api/auth/me/admin-reset/:resetId", handleAdminResetCancel),
  r.admin("GET", "/api/admin/invites", handleAdminInvitesList),
  r.admin("POST", "/api/admin/invites", handleAdminInviteCreate),
  r.admin("POST", "/api/admin/invites/:inviteId/resend", handleAdminInviteResend),
  r.admin("DELETE", "/api/admin/invites/:inviteId", handleAdminInviteRevoke),

  // Channels, Conversations, Read State & Mentions
  r.member("GET", "/api/channels", handleChannelsList),
  r.member("POST", "/api/channels", handleChannelCreate),
  r.member("PATCH", "/api/channels/:channelId/topic", handleChannelTopicPatch),
  r.member("PATCH", "/api/channels/:channelId/name", handleChannelNamePatch),
  r.member("POST", "/api/channels/:channelId/archive", handleChannelArchive),
  r.member("POST", "/api/channels/:channelId/restore", handleChannelRestore),
  r.member("POST", "/api/channels/:channelId/join", handleChannelJoin),
  r.member("POST", "/api/channels/:channelId/leave", handleChannelLeave),
  r.member("GET", "/api/channels/:channelId/members", handleChannelMembersList),
  r.member("POST", "/api/channels/:channelId/members", handleChannelMemberAdd),
  r.member("DELETE", "/api/channels/:channelId/members/:userId", handleChannelMemberRemove),
  r.member("GET", "/api/conversations", handleConversationsList),
  r.member(
    "PUT",
    "/api/conversations/:conversationId/notifications",
    handleConversationNotificationPreferencePut,
  ),
  r.member("PUT", "/api/conversations/:conversationId/favorite", handleConversationFavoritePut),
  r.member("GET", "/api/conversations/:conversationId/pins", handleConversationPinsList),
  r.member("POST", "/api/conversations/:conversationId/pins", handleConversationPinAdd),
  r.member(
    "DELETE",
    "/api/conversations/:conversationId/pins/:messageId",
    handleConversationPinRemove,
  ),
  r.member("POST", "/api/conversations/:conversationId/read", handleConversationRead),
  r.member(
    "POST",
    "/api/conversations/:conversationId/threads/:rootMessageId/read",
    handleThreadRead,
  ),
  r.member("POST", "/api/conversations/:conversationId/unread", handleConversationUnread),
  r.member(
    "POST",
    "/api/conversations/:conversationId/threads/:rootMessageId/unread",
    handleThreadUnread,
  ),
  r.member("GET", "/api/mentions", handleMentionsList),
  r.member("GET", "/api/search", handleSearch),
  r.member("GET", "/api/threads", handleThreadList),
  r.member("GET", "/api/later", handleLaterList),
  r.member("GET", "/api/later/ids", handleLaterIds),
  r.member("PUT", "/api/later/:messageId", handleLaterSave),
  r.member("DELETE", "/api/later/:messageId", handleLaterRemove),
  r.member("GET", "/api/scheduled-messages", handleScheduledMessageList),
  r.member("GET", "/api/scheduled-messages/counts", handleScheduledMessageCounts),
  r.member("POST", "/api/scheduled-messages", handleMessageSchedule),
  r.member("PATCH", "/api/scheduled-messages/:scheduledMessageId", handleScheduledMessageEdit),
  r.member("DELETE", "/api/scheduled-messages/:scheduledMessageId", handleScheduledMessageCancel),
  r.member("POST", "/api/scheduled-messages/:scheduledMessageId/send", handleScheduledMessageSend),

  // Messages, DMs, Threads & Reactions
  r.member("GET", "/api/conversations/:conversationId/messages", handleConversationMessagesList),
  r.member("POST", "/api/conversations/:conversationId/messages", handleConversationMessageSend),
  r.member("POST", "/api/dm/:recipientUserId/messages", handleDirectMessageSend),
  r.member("POST", "/api/group-dms/messages", handleGroupDirectMessageSend),
  r.member(
    "GET",
    "/api/conversations/:conversationId/threads/:rootMessageId",
    handleConversationThreadGet,
  ),
  r.member(
    "POST",
    "/api/conversations/:conversationId/threads/:rootMessageId/replies",
    handleConversationThreadReplySend,
  ),
  r.member("PATCH", "/api/messages/:messageId", handleMessageEdit),
  r.member("DELETE", "/api/messages/:messageId", handleMessageDelete),
  r.member("DELETE", "/api/messages/:messageId/link-preview", handleLinkPreviewRemove),
  r.member("PUT", "/api/messages/:messageId/poll/vote", handlePollVote),
  r.member("POST", "/api/messages/:messageId/poll/close", handlePollClose),
  r.member("POST", "/api/messages/:messageId/reactions", handleMessageReactionAdd),
  r.member("DELETE", "/api/messages/:messageId/reactions/:emoji", handleMessageReactionRemove),

  // Channel Projects & Tasks
  r.member("GET", "/api/channels/:channelId/projects", handleProjectsList),
  r.member("POST", "/api/channels/:channelId/projects", handleProjectCreate),
  r.member("GET", "/api/projects/:projectId", handleProjectGet),
  r.member("PATCH", "/api/projects/:projectId", handleProjectRename),
  r.member("DELETE", "/api/projects/:projectId", handleProjectDelete),
  r.member("POST", "/api/projects/:projectId/tasks", handleTaskCreate),
  r.member("POST", "/api/projects/:projectId/charts", handleChartCreate),
  r.member("PATCH", "/api/projects/:projectId/charts/:chartId", handleChartUpdate),
  r.member("DELETE", "/api/projects/:projectId/charts/:chartId", handleChartDelete),
  r.member("PATCH", "/api/tasks/:taskId", handleTaskUpdate),
  r.member("DELETE", "/api/tasks/:taskId", handleTaskDelete),

  // Push notifications
  r.member("GET", "/api/push", handlePushConfigGet),
  r.member("PUT", "/api/push/subscription", handlePushSubscriptionPut),
  r.member("DELETE", "/api/push/subscription", handlePushSubscriptionDelete),
  r.member("POST", "/api/push/test", handlePushTest),

  // Channel Whiteboards
  r.member("GET", "/api/channels/:channelId/whiteboards", handleWhiteboardsList),
  r.member("POST", "/api/channels/:channelId/whiteboards", handleWhiteboardCreate),
  r.member("GET", "/api/whiteboards/:whiteboardId", handleWhiteboardGet),
  r.member("PATCH", "/api/whiteboards/:whiteboardId", handleWhiteboardRename),
  r.member("DELETE", "/api/whiteboards/:whiteboardId", handleWhiteboardDelete),
  r.member("POST", "/api/whiteboards/:whiteboardId/elements", handleWhiteboardSave),
  // Channel Notes
  r.member("GET", "/api/channels/:channelId/notes", handleNotesList),
  r.member("POST", "/api/channels/:channelId/notes", handleNoteCreate),
  r.member("GET", "/api/notes/:noteId", handleNoteGet),
  r.member("PATCH", "/api/notes/:noteId", handleNoteRename),
  r.member("DELETE", "/api/notes/:noteId", handleNoteDelete),
  r.member("POST", "/api/notes/:noteId/updates", handleNoteSave),

  // Incoming webhooks
  r.member("GET", "/api/channels/:channelId/webhooks", handleWebhooksList),
  r.member("POST", "/api/channels/:channelId/webhooks", handleWebhookCreate),
  r.member("POST", "/api/webhooks/:webhookId/address", handleWebhookAddressReplace),
  r.member("DELETE", "/api/webhooks/:webhookId", handleWebhookDelete),
  r.webhook("POST", "/api/hooks/:token", handleWebhookPost),

  // Slack import
  r.admin("GET", "/api/admin/slack-imports", handleSlackImportsList),
  r.admin("POST", "/api/admin/slack-imports", handleSlackImportStart),
  r.admin("POST", "/api/admin/slack-imports/:importId/people", handleSlackPeopleAdd),
  r.admin("POST", "/api/admin/slack-imports/:importId/channels", handleSlackChannelsAdd),
  r.admin("POST", "/api/admin/slack-imports/:importId/messages", handleSlackMessagesAdd),
  r.admin("POST", "/api/admin/slack-imports/:importId/publish", handleSlackImportPublish),
  r.admin("DELETE", "/api/admin/slack-imports/:importId", handleSlackImportRemove),

  // Bots: what people do with them
  r.member("GET", "/api/bots", handleBotsList),
  r.member("POST", "/api/bots", handleBotCreate),
  r.member("POST", "/api/bots/:botId/key", handleBotKeyReplace),
  r.member("PATCH", "/api/bots/:botId", handleBotReadsSet),
  r.member("DELETE", "/api/bots/:botId", handleBotStop),
  r.admin("GET", "/api/admin/bots", handleAdminBotsList),
  r.admin("DELETE", "/api/admin/bots/:botId", handleAdminBotStop),

  // Bots: what their programs do, with a key
  r.bot("GET", "/api/bot/channels", handleBotChannelsList),
  r.bot("POST", "/api/bot/updates", handleBotUpdates),
  r.bot("GET", "/api/bot/messages/:messageId/thread", handleBotThreadGet),
  r.bot("POST", "/api/bot/channels/:channelId/messages", handleBotMessageSend),
  r.bot("POST", "/api/bot/messages/:messageId/replies", handleBotReplySend),
  r.bot("POST", "/api/bot/messages/:messageId/reactions", handleBotReactionAdd),
  r.bot("DELETE", "/api/bot/messages/:messageId/reactions/:emoji", handleBotReactionRemove),

  // Attachments
  r.member("POST", "/api/attachments", handleAttachmentUpload),
  r.member("GET", "/api/attachments/:attachmentId", handleAttachmentDownload),
  r.member("PUT", "/api/attachments/:attachmentId/preview", handleAttachmentPreviewUpload),
  r.member("GET", "/api/attachments/:attachmentId/preview", handleAttachmentPreviewDownload),
]);

const apiRouter = createRouter({
  routes: API_ROUTES,
  auth: {
    authenticateMember: authenticateMemberContext,
    authenticateAdmin: authenticateAdminContext,
    authenticateBot: authenticateBotContext,
  },
  onAuthenticatedResponse: (response, { env, auth }) =>
    attachRolledSessionCookie(
      response,
      {
        token: auth.auth.sessionToken,
        createdAt: auth.auth.sessionCreatedAt,
        rolled: auth.auth.rolled,
      },
      { secure: resolveCookieSecure(env) },
    ),
});

/**
 * Worker entry routing. In the production-style config, workerd runs the
 * Worker first so every API, WebSocket, static-asset, and SPA response
 * receives consistent routing and baseline security headers.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  // Ahead of the router, which would answer a wrong method or Origin in a way an unknown route does not.
  if (pathname === BACKUP_STATUS_POST_PATH) {
    return handleBackupStatusPost(request, env, ctx);
  }

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return apiRouter.handle(request, env, ctx);
  }

  if (pathname === "/ws") {
    return handleRealtime(request, env, ctx);
  }

  if (pathname.startsWith("/ws/")) {
    return notFoundResponse();
  }

  if (pathname.startsWith("/assets/")) {
    return handleStaticAsset(request, env);
  }

  if (env.ASSETS !== undefined) {
    return handleSpaAsset(request, env);
  }

  return notFoundResponse();
}
