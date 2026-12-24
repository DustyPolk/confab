import type {
  AddChannelMemberResponse,
  ArchiveChannelResponse,
  AdminMemberListResponse,
  ApiErrorBody,
  AttachmentPreviewResponse,
  AuthSessionResponse,
  BackupStatusResponse,
  ChannelDirectoryResponse,
  ChannelMemberListResponse,
  ConversationListResponse,
  ConversationFavoriteResponse,
  ConversationNotificationPreferenceResponse,
  ConversationPinsResponse,
  ConversationReadResponse,
  CreateInviteResponse,
  CreateChannelResponse,
  CancelAdminResetResponse,
  CancelPasswordResetResponse,
  AdminResetNoticeResponse,
  CreatePasswordResetResponse,
  EndSessionResponse,
  InviteInspectResponse,
  InviteListResponse,
  JoinChannelResponse,
  LeaveChannelResponse,
  LogoutResponse,
  MemberDirectoryResponse,
  MembershipStatus,
  AlertSettingsResponse,
  CustomEmojiListResponse,
  CustomEmojiResponse,
  CustomStatus,
  CustomStatusListResponse,
  CustomStatusResponse,
  LaterIdsResponse,
  LaterListResponse,
  MentionListResponse,
  RemoveCustomEmojiResponse,
  CancelScheduledMessageResponse,
  RemoveFromLaterResponse,
  SaveForLaterResponse,
  ScheduledMessageCounts,
  ScheduledMessageListResponse,
  ScheduledMessageResponse,
  SendScheduledMessageResponse,
  MessageListResponse,
  MessageMutationResponse,
  NotificationPreferenceLevel,
  PasswordChangeResponse,
  PasswordResetAcceptResponse,
  PasswordResetInspectResponse,
  PasswordResetRequestResponse,
  PinMessageResponse,
  PollChangeResponse,
  ReactionMutationResponse,
  QuietHours,
  RemoveChannelMemberResponse,
  ResendInviteResponse,
  RevokeInviteResponse,
  Role,
  SearchResponse,
  SendMessageResponse,
  SendDirectMessageResponse,
  SendReplyResponse,
  SendTestEmailResponse,
  SignedInDevicesResponse,
  ThreadListResponse,
  ThreadResponse,
  ThreadReadResponse,
  UnpinMessageResponse,
  RenameChannelResponse,
  UpdateChannelTopicResponse,
  UpdateMemberResponse,
  UpdateWorkspaceResponse,
  UploadAttachmentResponse,
} from "../shared/api";
import type {
  ConfirmTwoFactorResponse,
  DismissTwoFactorNoticesResponse,
  SecondStepCode,
  StartTwoFactorResponse,
  TurnOffTwoFactorResponse,
  TwoFactorState,
} from "../shared/two-factor";
import type { ScheduleMessageValues } from "../shared/scheduled-messages";
import {
  ATTACHMENT_FILENAME_HEADER,
  ATTACHMENT_UPLOAD_PATH,
  attachmentPreviewPath,
  VOICE_DURATION_HEADER,
  encodeAttachmentFilenameHeader,
} from "../shared/attachments";
import type { NewPoll } from "../shared/polls";
import type {
  ChannelCreateFormValues,
  CreateInviteFormValues,
  InviteAcceptFormValues,
  PasswordChangeFormValues,
  PasswordResetAcceptFormValues,
  SetupFormValues,
  SignInFormValues,
} from "../shared/validation";

import { deviceCopy } from "./device-copy";
import { takeOpeningAnswer } from "./opening-answers";
import { waitForHold } from "./request-hold";
import {
  ApiRequestError,
  type FetchMessagesTransportOptions,
  type WebRealtimePort,
  type WebTransportPort,
  type MarkReadTransportInput,
} from "./transport";

export { ApiRequestError };

/** Builds a structured API error from a non-2xx response body. */
function errorFromResponseText(status: number, text: string): ApiRequestError {
  let payload: unknown;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = undefined;
    }
  }
  const errorBody = payload as ApiErrorBody | undefined;
  const code =
    typeof errorBody?.error?.code === "string" ? errorBody.error.code : "unexpected_error";
  const message =
    typeof errorBody?.error?.message === "string"
      ? errorBody.error.message
      : `The server returned HTTP ${status}.`;
  const fields =
    errorBody?.error?.fields !== undefined && typeof errorBody.error.fields === "object"
      ? errorBody.error.fields
      : undefined;
  return new ApiRequestError(status, code, message, fields);
}

/**
 * Same-origin JSON request, once the server has said who is signed in. Throws
 * `ApiRequestError` for every failure.
 */
export async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const held = waitForHold(init.method ?? "GET", init.signal);
  if (held !== null) {
    await held;
  }
  const answer = init.method === "GET" ? takeOpeningAnswer(path) : undefined;
  if (answer !== undefined) {
    return answer as T;
  }
  return requestJsonNow<T>(path, init);
}

/** For what has to be asked before anyone is known to be signed in. */
export async function requestJsonNow<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init, headers });
  } catch {
    throw new ApiRequestError(
      0,
      "network_error",
      "Could not reach the server. Check your connection and try again.",
    );
  }

  const text = await response.text();
  let payload: unknown;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    throw errorFromResponseText(response.status, text);
  }

  if (payload === undefined) {
    throw new ApiRequestError(
      response.status,
      "invalid_response",
      "The server returned an unexpected response.",
    );
  }
  deviceCopy.serverAnswered();
  return payload as T;
}

/** POST /api/setup — completes first-run setup and signs the first Admin in. */
export function submitSetup(values: SetupFormValues): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/setup", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** POST /api/auth/login — signs in with email and password and starts a fresh session. */
export function signIn(
  values: SignInFormValues & { code: SecondStepCode | null },
  options: { keepsDeviceCopy: boolean },
): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ ...values, code: values.code?.code, ...options }),
  });
}

/** Also where the opening answer leaves the state it brings along. */
export const TWO_FACTOR_PATH = "/api/auth/me/two-factor";

/** GET — whether two-factor sign-in is on, and what this device should tell the Member. */
export function fetchTwoFactorState(signal?: AbortSignal): Promise<TwoFactorState> {
  return requestJson<TwoFactorState>(TWO_FACTOR_PATH, { method: "GET", signal });
}

function postTwoFactor<T>(step: string, body: unknown): Promise<T> {
  return requestJson<T>(`${TWO_FACTOR_PATH}${step}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Checks the password and gets a new key for the authenticator app. Turns nothing on yet. */
export function startTwoFactor(password: string): Promise<StartTwoFactorResponse> {
  return postTwoFactor("", { password });
}

/** Turns two-factor sign-in on. The recovery codes in the answer can't be asked for again. */
export function confirmTwoFactor(code: string): Promise<ConfirmTwoFactorResponse> {
  return postTwoFactor("/confirm", { code });
}

export function turnOffTwoFactor(password: string, code: string): Promise<TurnOffTwoFactorResponse> {
  return postTwoFactor("/off", { password, code });
}

/** This device has shown the notices up to `lastSeenId`. */
export function dismissTwoFactorNotices(lastSeenId: number): Promise<DismissTwoFactorNoticesResponse> {
  return postTwoFactor("/notices", { lastSeenId });
}

/**
 * POST /api/password-resets/request — asks for a reset link by email. Every
 * 202 means the same thing to the page: the request was received. The server
 * says nothing about the address, so neither does this function.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  await requestJson<PasswordResetRequestResponse>("/api/password-resets/request", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

/** POST /api/auth/logout — revokes the current session and clears the cookie. */
export function signOut(): Promise<LogoutResponse> {
  return requestJsonNow<LogoutResponse>("/api/auth/logout", { method: "POST" });
}

/** GET /api/auth/sessions — where the signed-in Member is signed in. */
export function fetchSignedInDevices(signal?: AbortSignal): Promise<SignedInDevicesResponse> {
  return requestJson<SignedInDevicesResponse>("/api/auth/sessions", { method: "GET", signal });
}

/** DELETE /api/auth/sessions/:sessionId — ends one of the Member's own sessions. */
export function endSession(sessionId: string): Promise<EndSessionResponse> {
  return requestJson<EndSessionResponse>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}

/** PATCH /api/auth/me — updates the signed-in User's display name. */
export function updateDisplayName(displayName: string): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/auth/me", {
    method: "PATCH",
    body: JSON.stringify({ displayName }),
  });
}

/** Sends a picture as the whole body of a request, and reads the JSON answer. */
async function sendPicture<T>(
  method: "PUT" | "POST",
  path: string,
  image: Blob,
  contentType: string,
): Promise<T> {
  await waitForHold(method);
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      "content-type": contentType,
    },
    body: image,
  });

  const text = await response.text();
  if (!response.ok) {
    throw errorFromResponseText(response.status, text);
  }
  let payload: unknown;
  try {
    payload = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  if (payload === undefined) {
    throw new ApiRequestError(
      response.status,
      "invalid_response",
      "The server returned an unexpected response.",
    );
  }
  return payload as T;
}

/** PUT /api/auth/me/avatar — uploads a cropped PNG/JPEG/WebP Avatar image. */
export const uploadAvatar = (image: Blob, contentType: string): Promise<AuthSessionResponse> =>
  sendPicture("PUT", "/api/auth/me/avatar", image, contentType);

const CUSTOM_EMOJI_PATH = "/api/custom-emoji";

/** GET /api/custom-emoji: all of the Workspace's. */
export function fetchCustomEmoji(signal?: AbortSignal): Promise<CustomEmojiListResponse> {
  return requestJson<CustomEmojiListResponse>(CUSTOM_EMOJI_PATH, { method: "GET", signal });
}

/** POST /api/custom-emoji: adds one, for everyone in the Workspace. */
export const addCustomEmoji = (name: string, image: Blob): Promise<CustomEmojiResponse> =>
  sendPicture(
    "POST",
    `${CUSTOM_EMOJI_PATH}?${new URLSearchParams({ name }).toString()}`,
    image,
    image.type,
  );

/** Human-readable error for an action on a Message, without echoing Message bodies. */
export function actionErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError) {
    return error.fields?.body ?? error.fields?.sendAt ?? error.message;
  }
  return fallback;
}

/** DELETE /api/messages/:messageId/link-preview: for the author. */
/** All of the Member's choices, by their place in the Poll. None takes the vote back. */
export const voteInPoll = (
  messageId: string,
  options: readonly number[],
): Promise<PollChangeResponse> =>
  requestJson(`/api/messages/${encodeURIComponent(messageId)}/poll/vote`, {
    method: "PUT",
    body: JSON.stringify({ options }),
  });

export const closePoll = (messageId: string): Promise<PollChangeResponse> =>
  requestJson(`/api/messages/${encodeURIComponent(messageId)}/poll/close`, { method: "POST" });

export const removeLinkPreview = (messageId: string): Promise<void> =>
  requestJson<void>(`/api/messages/${encodeURIComponent(messageId)}/link-preview`, {
    method: "DELETE",
  });

/** DELETE /api/custom-emoji/:emojiId: for whoever added it, or an Admin. */
export function removeCustomEmoji(id: string): Promise<RemoveCustomEmojiResponse> {
  return requestJson<RemoveCustomEmojiResponse>(`${CUSTOM_EMOJI_PATH}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/** DELETE /api/auth/me/avatar — removes the signed-in User's uploaded Avatar. */
export function removeAvatar(): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/auth/me/avatar", {
    method: "DELETE",
  });
}

/** POST /api/auth/me/password — changes the signed-in User's password. */
export function changePassword(values: PasswordChangeFormValues): Promise<PasswordChangeResponse> {
  return requestJson<PasswordChangeResponse>("/api/auth/me/password", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** GET /api/auth/me — returns null when there is no active session. */
export async function fetchSession(signal?: AbortSignal): Promise<AuthSessionResponse | null> {
  try {
    return await requestJson<AuthSessionResponse>("/api/auth/me", { method: "GET", signal });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

/** POST /api/invites/inspect — checks an invite token submitted in the request body. */
export function inspectInvite(token: string, signal?: AbortSignal): Promise<InviteInspectResponse> {
  return requestJson<InviteInspectResponse>("/api/invites/inspect", {
    method: "POST",
    body: JSON.stringify({ token }),
    signal,
  });
}

/** POST /api/invites/accept — creates the invited User and starts a Member session. */
export function acceptInvite(values: InviteAcceptFormValues): Promise<AuthSessionResponse> {
  return requestJson<AuthSessionResponse>("/api/invites/accept", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** GET /api/admin/invites — Admin invite metadata and derived statuses. */
export function fetchInvites(signal?: AbortSignal): Promise<InviteListResponse> {
  return requestJson<InviteListResponse>("/api/admin/invites", {
    method: "GET",
    signal,
  });
}

/** POST /api/admin/invites — creates a new invite and returns its one-time link. */
export function createInvite(email: CreateInviteFormValues["email"]): Promise<CreateInviteResponse> {
  return requestJson<CreateInviteResponse>("/api/admin/invites", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

/** POST /api/admin/invites/:inviteId/resend — replaces a pending invite with a fresh link and emails it. */
export function resendInvite(inviteId: string): Promise<ResendInviteResponse> {
  return requestJson<ResendInviteResponse>(
    `/api/admin/invites/${encodeURIComponent(inviteId)}/resend`,
    { method: "POST" },
  );
}

/** POST /api/admin/email/test — sends a fixed test message to the signed-in Admin's own address. */
export function sendTestEmail(): Promise<SendTestEmailResponse> {
  return requestJson<SendTestEmailResponse>("/api/admin/email/test", { method: "POST" });
}

/** DELETE /api/admin/invites/:inviteId — revokes a pending invite. */
export function revokeInvite(inviteId: string): Promise<RevokeInviteResponse> {
  return requestJson<RevokeInviteResponse>(
    `/api/admin/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
}

/** PATCH /api/workspace — Admin rename of the Workspace. */
export function updateWorkspace(name: string): Promise<UpdateWorkspaceResponse> {
  return requestJson<UpdateWorkspaceResponse>("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

/** GET /api/members — active Members for pickers: ID, Handle, display name, Avatar; no emails. */
export function fetchMembers(signal?: AbortSignal): Promise<MemberDirectoryResponse> {
  return requestJson<MemberDirectoryResponse>("/api/members", { method: "GET", signal });
}

/** GET /api/channels — public Channel directory (including #general) with joined status. */
export function fetchChannels(signal?: AbortSignal): Promise<ChannelDirectoryResponse> {
  return requestJson<ChannelDirectoryResponse>("/api/channels", { method: "GET", signal });
}

/** POST /api/channels — creates a public or private Channel and auto-joins the creator. */
export function createChannel(values: ChannelCreateFormValues): Promise<CreateChannelResponse> {
  return requestJson<CreateChannelResponse>("/api/channels", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

/** POST /api/channels/:channelId/join — idempotently joins a public Channel. */
export function joinChannel(channelId: string): Promise<JoinChannelResponse> {
  return requestJson<JoinChannelResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/join`,
    { method: "POST" },
  );
}

/** POST /api/channels/:channelId/leave — idempotently leaves a Channel. */
export function leaveChannel(channelId: string): Promise<LeaveChannelResponse> {
  return requestJson<LeaveChannelResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/leave`,
    { method: "POST" },
  );
}

/** GET /api/channels/:channelId/members — active Members of a Channel (no emails). */
export function fetchChannelMembers(
  channelId: string,
  signal?: AbortSignal,
): Promise<ChannelMemberListResponse> {
  return requestJson<ChannelMemberListResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/members`,
    { method: "GET", signal },
  );
}

/** POST /api/channels/:channelId/members — adds an active Member to a Channel. */
export function addChannelMember(
  channelId: string,
  userId: string,
): Promise<AddChannelMemberResponse> {
  return requestJson<AddChannelMemberResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/members`,
    { method: "POST", body: JSON.stringify({ userId }) },
  );
}

/** DELETE /api/channels/:channelId/members/:userId — removes a Member from a Channel. */
export function removeChannelMember(
  channelId: string,
  userId: string,
): Promise<RemoveChannelMemberResponse> {
  return requestJson<RemoveChannelMemberResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

/** PATCH /api/channels/:channelId/name — renames a Channel. */
export function renameChannel(channelId: string, slug: string): Promise<RenameChannelResponse> {
  return requestJson<RenameChannelResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/name`,
    { method: "PATCH", body: JSON.stringify({ slug }) },
  );
}

/** POST /api/channels/:channelId/archive — makes a Channel read-only for everyone. */
export function archiveChannel(channelId: string): Promise<ArchiveChannelResponse> {
  return requestJson<ArchiveChannelResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/archive`,
    { method: "POST" },
  );
}

/** POST /api/channels/:channelId/restore — brings an archived Channel back. */
export function restoreChannel(channelId: string): Promise<ArchiveChannelResponse> {
  return requestJson<ArchiveChannelResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/restore`,
    { method: "POST" },
  );
}

/** PATCH /api/channels/:channelId/topic — updates or clears a Channel's topic. */
export function updateChannelTopic(
  channelId: string,
  topic: string | null,
): Promise<UpdateChannelTopicResponse> {
  return requestJson<UpdateChannelTopicResponse>(
    `/api/channels/${encodeURIComponent(channelId)}/topic`,
    { method: "PATCH", body: JSON.stringify({ topic }) },
  );
}

/** GET /api/conversations/:conversationId/pins — lists pinned Messages newest-pinned-first. */
export function fetchConversationPins(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationPinsResponse> {
  return requestJson<ConversationPinsResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/pins`,
    { method: "GET", signal },
  );
}

/** POST /api/conversations/:conversationId/pins — pins a live Message in a Conversation. */
export function pinMessage(
  conversationId: string,
  messageId: string,
): Promise<PinMessageResponse> {
  return requestJson<PinMessageResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/pins`,
    { method: "POST", body: JSON.stringify({ messageId }) },
  );
}

/** DELETE /api/conversations/:conversationId/pins/:messageId — removes a Pin from a live Message. */
export function unpinMessage(
  conversationId: string,
  messageId: string,
): Promise<UnpinMessageResponse> {
  return requestJson<UnpinMessageResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/pins/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
}

/** GET /api/conversations — sidebar summaries for the acting Member. */
export function fetchConversations(signal?: AbortSignal): Promise<ConversationListResponse> {
  return requestJson<ConversationListResponse>("/api/conversations", { method: "GET", signal });
}

/**
 * PUT /api/conversations/:conversationId/notifications — persists the acting
 * Member's Notification preference (`all`, `mentions`, or `muted`) and syncs
 * it across open tabs.
 */
export function updateConversationNotificationPreference(
  conversationId: string,
  level: NotificationPreferenceLevel,
): Promise<ConversationNotificationPreferenceResponse> {
  return requestJson<ConversationNotificationPreferenceResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/notifications`,
    {
      method: "PUT",
      body: JSON.stringify({ level }),
    },
  );
}

/** PUT /api/conversations/:conversationId/favorite */
export function setConversationFavorite(
  conversationId: string,
  favorite: boolean,
): Promise<ConversationFavoriteResponse> {
  return requestJson<ConversationFavoriteResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/favorite`,
    { method: "PUT", body: JSON.stringify({ favorite }) },
  );
}

export interface FetchMentionsOptions {
  /** Opaque cursor from the previous page's `nextCursor`. */
  before?: string | null;
  /** Optional page size; the server defaults to 50 and caps at 100. */
  limit?: number | null;
  signal?: AbortSignal;
}

/**
 * GET /api/mentions — the acting Member's direct Mentions newest-first, one
 * cursor-paged page at a time with Conversation/Thread context and derived
 * read/unread status.
 */
export function fetchMentions(options: FetchMentionsOptions = {}): Promise<MentionListResponse> {
  const query = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    query.set("before", options.before);
  }
  if (options.limit !== undefined && options.limit !== null) {
    query.set("limit", String(options.limit));
  }
  const queryString = query.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  return requestJson<MentionListResponse>(`/api/mentions${suffix}`, {
    method: "GET",
    signal: options.signal,
  });
}

/** GET /api/threads: one page of the Threads the acting Member takes part in, newest Reply first. */
export function fetchThreadsPage(
  { unreadOnly, before }: { unreadOnly: boolean; before: string | null },
  signal?: AbortSignal,
): Promise<ThreadListResponse> {
  const query = new URLSearchParams();
  if (unreadOnly) {
    query.set("unread", "true");
  }
  if (before !== null) {
    query.set("before", before);
  }
  return requestJson<ThreadListResponse>(`/api/threads${query.size === 0 ? "" : `?${query}`}`, {
    method: "GET",
    signal,
  });
}

/** GET /api/later: one page of the acting Member's Later list, newest entry first. */
export function fetchLaterPage(
  before: string | null,
  signal?: AbortSignal,
): Promise<LaterListResponse> {
  const query = before === null ? "" : `?before=${encodeURIComponent(before)}`;
  return requestJson<LaterListResponse>(`/api/later${query}`, { method: "GET", signal });
}

/** GET /api/later/ids: the Messages on the acting Member's Later list. */
export function fetchLaterIds(signal?: AbortSignal): Promise<LaterIdsResponse> {
  return requestJson<LaterIdsResponse>("/api/later/ids", { method: "GET", signal });
}

const SCHEDULED_MESSAGES_PATH = "/api/scheduled-messages";
const scheduledMessagePath = (id: string): string =>
  `${SCHEDULED_MESSAGES_PATH}/${encodeURIComponent(id)}`;

/** GET /api/scheduled-messages: the acting Member's own. */
export function fetchScheduledMessages(
  signal?: AbortSignal,
): Promise<ScheduledMessageListResponse> {
  return requestJson<ScheduledMessageListResponse>(SCHEDULED_MESSAGES_PATH, {
    method: "GET",
    signal,
  });
}

/** GET /api/scheduled-messages/counts */
export function fetchScheduledMessageCounts(signal?: AbortSignal): Promise<ScheduledMessageCounts> {
  return requestJson<ScheduledMessageCounts>(`${SCHEDULED_MESSAGES_PATH}/counts`, {
    method: "GET",
    signal,
  });
}

/** POST /api/scheduled-messages. The same `clientMessageId` again schedules nothing new. */
export function scheduleMessage(input: ScheduleMessageValues): Promise<ScheduledMessageResponse> {
  return requestJson<ScheduledMessageResponse>(SCHEDULED_MESSAGES_PATH, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** PATCH /api/scheduled-messages/:id */
export function editScheduledMessage(
  id: string,
  change: { body?: string; sendAt?: string },
): Promise<ScheduledMessageResponse> {
  return requestJson<ScheduledMessageResponse>(scheduledMessagePath(id), {
    method: "PATCH",
    body: JSON.stringify(change),
  });
}

/** DELETE /api/scheduled-messages/:id */
export function cancelScheduledMessage(id: string): Promise<CancelScheduledMessageResponse> {
  return requestJson<CancelScheduledMessageResponse>(scheduledMessagePath(id), {
    method: "DELETE",
  });
}

/** POST /api/scheduled-messages/:id/send */
export function sendScheduledMessageNow(id: string): Promise<SendScheduledMessageResponse> {
  return requestJson<SendScheduledMessageResponse>(`${scheduledMessagePath(id)}/send`, {
    method: "POST",
  });
}

/** GET /api/custom-statuses: everyone's in the Workspace. */
export function fetchCustomStatuses(signal?: AbortSignal): Promise<CustomStatusListResponse> {
  return requestJson<CustomStatusListResponse>("/api/custom-statuses", { method: "GET", signal });
}

const OWN_CUSTOM_STATUS_PATH = "/api/auth/me/custom-status";

/** PUT /api/auth/me/custom-status: the acting Member's own. */
export function setCustomStatus(customStatus: CustomStatus): Promise<CustomStatusResponse> {
  return requestJson<CustomStatusResponse>(OWN_CUSTOM_STATUS_PATH, {
    method: "PUT",
    body: JSON.stringify(customStatus),
  });
}

/** DELETE /api/auth/me/custom-status */
export function clearCustomStatus(): Promise<CustomStatusResponse> {
  return requestJson<CustomStatusResponse>(OWN_CUSTOM_STATUS_PATH, { method: "DELETE" });
}

/** GET /api/auth/me/alert-settings: the acting Member's own Quiet hours and Pause. */
export function fetchAlertSettings(signal?: AbortSignal): Promise<AlertSettingsResponse> {
  return requestJson<AlertSettingsResponse>("/api/auth/me/alert-settings", { method: "GET", signal });
}

/** PUT /api/auth/me/quiet-hours */
export function setQuietHours(quietHours: QuietHours): Promise<AlertSettingsResponse> {
  return requestJson<AlertSettingsResponse>("/api/auth/me/quiet-hours", {
    method: "PUT",
    body: JSON.stringify(quietHours),
  });
}

/** DELETE /api/auth/me/quiet-hours */
export function removeQuietHours(): Promise<AlertSettingsResponse> {
  return requestJson<AlertSettingsResponse>("/api/auth/me/quiet-hours", { method: "DELETE" });
}

/** PUT /api/auth/me/pause */
export function setPause(until: Date): Promise<AlertSettingsResponse> {
  return requestJson<AlertSettingsResponse>("/api/auth/me/pause", {
    method: "PUT",
    body: JSON.stringify({ until: until.toISOString() }),
  });
}

/** DELETE /api/auth/me/pause: turns alerts on, also during Quiet hours until those end. */
export function turnAlertsOn(): Promise<AlertSettingsResponse> {
  return requestJson<AlertSettingsResponse>("/api/auth/me/pause", { method: "DELETE" });
}

/**
 * PUT /api/later/:messageId. With `savedAt`, a removed entry goes back to its old
 * place. `remindAt` sets its Reminder, null removes it.
 */
export function saveForLater(
  messageId: string,
  change: { savedAt?: string; remindAt?: string | null } = {},
): Promise<SaveForLaterResponse> {
  return requestJson<SaveForLaterResponse>(`/api/later/${encodeURIComponent(messageId)}`, {
    method: "PUT",
    body: JSON.stringify(change),
  });
}

/** DELETE /api/later/:messageId. */
export function removeFromLater(messageId: string): Promise<RemoveFromLaterResponse> {
  return requestJson<RemoveFromLaterResponse>(`/api/later/${encodeURIComponent(messageId)}`, {
    method: "DELETE",
  });
}

/**
 * GET /api/search — full-text search across live Messages, Replies, and
 * Attachment filenames in the acting Member's Conversations.
 */
export function fetchSearch(options: {
  q: string;
  before?: string | null;
  limit?: number;
  signal?: AbortSignal;
}): Promise<SearchResponse> {
  const query = new URLSearchParams();
  query.set("q", options.q);
  if (options.before !== undefined && options.before !== null) {
    query.set("before", options.before);
  }
  if (options.limit !== undefined) {
    query.set("limit", String(options.limit));
  }
  return requestJson<SearchResponse>(`/api/search?${query.toString()}`, {
    method: "GET",
    signal: options.signal,
  });
}

/**
 * GET /api/conversations/:conversationId/messages — main-timeline root
 * Messages newest-first. Pass mutually exclusive `before`, `after`, or
 * `around` sequence cursors (and optional `limit`) to page or anchor a window.
 */
export function fetchMessages(
  conversationId: string,
  options: FetchMessagesTransportOptions = {},
): Promise<MessageListResponse> {
  const query = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    query.set("before", options.before);
  }
  if (options.after !== undefined && options.after !== null) {
    query.set("after", options.after);
  }
  if (options.around !== undefined && options.around !== null) {
    query.set("around", options.around);
  }
  if (options.limit !== undefined && options.limit !== null) {
    query.set("limit", String(options.limit));
  }
  const queryString = query.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  return requestJson<MessageListResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages${suffix}`,
    { method: "GET", signal: options.signal },
  );
}

/**
 * POST /api/conversations/:conversationId/read — advances the acting Member's
 * Conversation read position monotonically, capped at the newest Message. The
 * optional explicit `sequence` is the newest loaded root Message; omitting it
 * advances to the server's newest sequence. With a `seenRevision` from before the
 * Member marked something unread, it changes nothing and answers how things are.
 */
export function markConversationRead(
  conversationId: string,
  input: MarkReadTransportInput = {},
): Promise<ConversationReadResponse> {
  return requestJson<ConversationReadResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/read`,
    { method: "POST", body: JSON.stringify(markReadBody(input)) },
  );
}

function markReadBody({ sequence, seenRevision }: MarkReadTransportInput): MarkReadTransportInput {
  return {
    ...(sequence == null ? {} : { sequence }),
    ...(seenRevision == null ? {} : { seenRevision }),
  };
}

/** Marks all of a Conversation read because the Member asked for it, whatever was marked unread. */
export async function markWholeConversationRead(
  conversationId: string,
): Promise<ConversationReadResponse> {
  const answer = await markConversationRead(conversationId);
  const { readSequence, latestSequence, readRevision } = answer.readState;
  return readSequence < latestSequence
    ? markConversationRead(conversationId, { seenRevision: readRevision })
    : answer;
}

/** POST /api/conversations/:conversationId/unread — unread from this root Message on. */
export function markConversationUnread(
  conversationId: string,
  messageId: string,
): Promise<ConversationReadResponse> {
  return requestJson<ConversationReadResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/unread`,
    { method: "POST", body: JSON.stringify({ messageId }) },
  );
}

/**
 * POST /api/conversations/:conversationId/messages — sends a root Message
 * with the caller's idempotency key. Retries of the same send must reuse the
 * same `clientMessageId`; the server returns the canonical Message.
 */
export function sendMessage(
  conversationId: string,
  input: { body: string; clientMessageId: string; attachmentIds?: string[]; poll?: NewPoll },
): Promise<SendMessageResponse> {
  return requestJson<SendMessageResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({
        body: input.body,
        clientMessageId: input.clientMessageId,
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
        poll: input.poll,
      }),
    },
  );
}

/**
 * GET /api/conversations/:conversationId/threads/:rootMessageId — the root
 * Message with Thread metadata plus one newest-first page of its Replies. Pass
 * `before` (the previous `nextCursor`) to load older Replies.
 */
export function fetchThread(
  conversationId: string,
  rootMessageId: string,
  options: { before?: string | null; signal?: AbortSignal } = {},
): Promise<ThreadResponse> {
  const query = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    query.set("before", options.before);
  }
  const queryString = query.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  return requestJson<ThreadResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}${suffix}`,
    { method: "GET", signal: options.signal },
  );
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/read —
 * advances a Thread participant's read position monotonically, capped at the
 * Thread's newest Message. Non-participants receive a no-op non-participant
 * state; the optional explicit `sequence` is the newest loaded Reply (or root).
 */
export function markThreadRead(
  conversationId: string,
  rootMessageId: string,
  input: MarkReadTransportInput = {},
): Promise<ThreadReadResponse> {
  return requestJson<ThreadReadResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/read`,
    { method: "POST", body: JSON.stringify(markReadBody(input)) },
  );
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/unread — unread from
 * this Reply on, for someone who takes part in the Thread.
 */
export function markThreadUnread(
  conversationId: string,
  rootMessageId: string,
  messageId: string,
): Promise<ThreadReadResponse> {
  return requestJson<ThreadReadResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/unread`,
    { method: "POST", body: JSON.stringify({ messageId }) },
  );
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/replies —
 * sends a Reply with the caller's idempotency key. Retries of the same send
 * must reuse the same `clientMessageId`; the server returns the canonical Reply
 * and the root's updated Thread metadata.
 */
export function sendReply(
  conversationId: string,
  rootMessageId: string,
  input: { body: string; clientMessageId: string; attachmentIds?: string[] },
): Promise<SendReplyResponse> {
  return requestJson<SendReplyResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/replies`,
    {
      method: "POST",
      body: JSON.stringify({
        body: input.body,
        clientMessageId: input.clientMessageId,
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
      }),
    },
  );
}

/**
 * POST /api/dm/:recipientUserId/messages, or POST /api/group-dms/messages for
 * several people — sends a DM Message, creating the DM Conversation with its first Message. Retries of the same send must
 * reuse the same `clientMessageId`; the server returns the canonical Message
 * and the Conversation summary.
 */
export function sendDirectMessage(
  recipientUserIds: readonly string[],
  input: { body: string; clientMessageId: string; attachmentIds?: string[] },
): Promise<SendDirectMessageResponse> {
  const [recipientUserId = ""] = recipientUserIds;
  const isGroup = recipientUserIds.length > 1;
  return requestJson<SendDirectMessageResponse>(
    isGroup
      ? "/api/group-dms/messages"
      : `/api/dm/${encodeURIComponent(recipientUserId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({
        ...(isGroup ? { recipientUserIds } : {}),
        body: input.body,
        clientMessageId: input.clientMessageId,
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
      }),
    },
  );
}

/**
 * PATCH /api/messages/:messageId — overwrites the caller's own Message body
 * and sets its edited marker. The response carries the canonical edited
 * Message and, for an edited Reply, the root's current Thread summary.
 */
export function editMessage(messageId: string, body: string): Promise<MessageMutationResponse> {
  return requestJson<MessageMutationResponse>(
    `/api/messages/${encodeURIComponent(messageId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ body }),
    },
  );
}

/**
 * DELETE /api/messages/:messageId — Tombstones a Message as its author, or as
 * an Admin moderating a public Channel. The response carries the canonical
 * content-free Tombstone and, for a deleted Reply, the root's updated Thread
 * summary so counts and last-reply metadata update immediately.
 */
export function deleteMessage(messageId: string): Promise<MessageMutationResponse> {
  return requestJson<MessageMutationResponse>(
    `/api/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
}

/**
 * POST /api/messages/:messageId/reactions — adds the acting Member's Reaction
 * for one Unicode emoji. Idempotent; returns the canonical Message carrying the
 * acting Member's updated Reaction summary.
 */
export function addReaction(
  messageId: string,
  emoji: string,
): Promise<ReactionMutationResponse> {
  return requestJson<ReactionMutationResponse>(
    `/api/messages/${encodeURIComponent(messageId)}/reactions`,
    { method: "POST", body: JSON.stringify({ emoji }) },
  );
}

/**
 * DELETE /api/messages/:messageId/reactions/:emoji — removes only the acting
 * Member's own Reaction tuple for the URL-encoded Unicode emoji. Idempotent;
 * returns the canonical Message carrying the updated Reaction summary.
 */
export function removeReaction(
  messageId: string,
  emoji: string,
): Promise<ReactionMutationResponse> {
  return requestJson<ReactionMutationResponse>(
    `/api/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
    { method: "DELETE" },
  );
}

/** GET /api/admin/members — Admin member list with emails, roles, status, and reset metadata. */
export function fetchAdminMembers(signal?: AbortSignal): Promise<AdminMemberListResponse> {
  return requestJson<AdminMemberListResponse>("/api/admin/members", { method: "GET", signal });
}

/** GET /api/admin/backup-status — what the host's backup script last reported, for Admins. */
export function fetchBackupStatus(signal?: AbortSignal): Promise<BackupStatusResponse> {
  return requestJson<BackupStatusResponse>("/api/admin/backup-status", { method: "GET", signal });
}

/** PATCH /api/admin/members/:userId — Admin role and/or status update. */
export function updateMember(
  userId: string,
  update: { role?: Role; status?: MembershipStatus },
): Promise<UpdateMemberResponse> {
  return requestJson<UpdateMemberResponse>(
    `/api/admin/members/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: JSON.stringify(update) },
  );
}

/** POST /api/admin/members/:userId/password-resets — creates a one-time reset link. */
export function createPasswordReset(userId: string): Promise<CreatePasswordResetResponse> {
  return requestJson<CreatePasswordResetResponse>(
    `/api/admin/members/${encodeURIComponent(userId)}/password-resets`,
    { method: "POST" },
  );
}

/** DELETE /api/admin/members/:userId/password-resets/:resetId — cancels a pending reset link. */
export function cancelPasswordReset(
  userId: string,
  resetId: string,
): Promise<CancelPasswordResetResponse> {
  return requestJson<CancelPasswordResetResponse>(
    `/api/admin/members/${encodeURIComponent(userId)}/password-resets/${encodeURIComponent(resetId)}`,
    { method: "DELETE" },
  );
}

/** GET /api/auth/me/admin-reset — the pending reset link an Admin made for the signed-in Member. */
export function fetchAdminResetNotice(signal?: AbortSignal): Promise<AdminResetNoticeResponse> {
  return requestJson<AdminResetNoticeResponse>("/api/auth/me/admin-reset", { method: "GET", signal });
}

/** DELETE /api/auth/me/admin-reset/:resetId — the Member cancels that link. */
export function cancelAdminReset(resetId: string): Promise<CancelAdminResetResponse> {
  return requestJson<CancelAdminResetResponse>(
    `/api/auth/me/admin-reset/${encodeURIComponent(resetId)}`,
    { method: "DELETE" },
  );
}

/** POST /api/password-resets/inspect — checks a reset token submitted only in the body. */
export function inspectPasswordReset(
  token: string,
  signal?: AbortSignal,
): Promise<PasswordResetInspectResponse> {
  return requestJson<PasswordResetInspectResponse>("/api/password-resets/inspect", {
    method: "POST",
    body: JSON.stringify({ token }),
    signal,
  });
}

/** POST /api/password-resets/accept — sets a new password from a reset link. */
export function acceptPasswordReset(
  values: PasswordResetAcceptFormValues,
): Promise<PasswordResetAcceptResponse> {
  return requestJson<PasswordResetAcceptResponse>("/api/password-resets/accept", {
    method: "POST",
    body: JSON.stringify(values),
  });
}

export interface UploadAttachmentOptions {
  /** Selected File; its name and media type become the stored metadata. */
  file: File;
  /** The length of a Voice message. */
  voiceDurationMs?: number;
  /** Upload progress percentage from 0 to 100 while bytes are sent. */
  onProgress?: (percent: number) => void;
  /** Aborting removes the in-flight upload from the composer draft. */
  signal?: AbortSignal;
}

/**
 * Uploads one file as a pending Attachment through `POST /api/attachments`
 * using XMLHttpRequest so the composer can show real upload progress. Raw file
 * bytes are the request body, `Content-Type` is the file media type, and
 * `X-Confab-Filename` carries the percent-encoded original filename.
 */
export async function uploadAttachment(
  options: UploadAttachmentOptions,
): Promise<UploadAttachmentResponse> {
  const { file, voiceDurationMs, onProgress, signal } = options;
  await waitForHold("POST", signal);
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ApiRequestError(0, "upload_aborted", "Upload cancelled."));
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    const onAbortSignal = (): void => {
      xhr.abort();
    };
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbortSignal);
      callback();
    };

    xhr.open("POST", ATTACHMENT_UPLOAD_PATH);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Accept", "application/json");
    xhr.setRequestHeader(
      "Content-Type",
      file.type.length > 0 ? file.type : "application/octet-stream",
    );
    xhr.setRequestHeader(ATTACHMENT_FILENAME_HEADER, encodeAttachmentFilenameHeader(file.name));
    if (voiceDurationMs !== undefined) {
      xhr.setRequestHeader(VOICE_DURATION_HEADER, String(voiceDurationMs));
    }

    xhr.upload.onprogress = (event) => {
      if (onProgress !== undefined && event.lengthComputable && event.total > 0) {
        onProgress(Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100))));
      }
    };
    xhr.onload = () => {
      finish(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          let payload: unknown;
          try {
            payload = JSON.parse(xhr.responseText) as unknown;
          } catch {
            payload = undefined;
          }
          const body = payload as Partial<UploadAttachmentResponse> | undefined;
          if (body?.attachment === undefined || typeof body.expiresAt !== "string") {
            reject(
              new ApiRequestError(
                xhr.status,
                "invalid_response",
                "The server returned an unexpected response.",
              ),
            );
            return;
          }
          onProgress?.(100);
          resolve(body as UploadAttachmentResponse);
          return;
        }
        reject(errorFromResponseText(xhr.status, xhr.responseText));
      });
    };
    xhr.onerror = () => {
      finish(() =>
        reject(
          new ApiRequestError(
            0,
            "network_error",
            "Could not reach the server. Check your connection and try again.",
          ),
        ),
      );
    };
    xhr.onabort = () => {
      finish(() => reject(new ApiRequestError(0, "upload_aborted", "Upload cancelled.")));
    };
    xhr.ontimeout = () => {
      finish(() =>
        reject(
          new ApiRequestError(0, "network_error", "The upload timed out. Please try again."),
        ),
      );
    };
    signal?.addEventListener("abort", onAbortSignal, { once: true });
    xhr.send(file);
  });
}

/** Production HTTP+WebSocket adapter satisfying `WebTransportPort`. */
export function createBrowserWebTransport(realtime: WebRealtimePort): WebTransportPort {
  return {
    realtime,
    fetchConversations,
    fetchChannelMembers,
    addChannelMember,
    removeChannelMember,
    fetchMessages,
    markConversationRead,
    markConversationUnread,
    sendMessage,
    sendDirectMessage,
    fetchThread,
    markThreadRead,
    markThreadUnread,
    sendReply,
    editMessage,
    deleteMessage,
    addReaction,
    removeReaction,
    voteInPoll,
    closePoll,
  };
}

/** PUT /api/attachments/:attachmentId/preview: for whoever uploaded the photo, before it is sent. */
export const uploadPhotoPreview = (
  attachmentId: string,
  preview: Blob,
  signal: AbortSignal,
): Promise<AttachmentPreviewResponse> =>
  requestJson(attachmentPreviewPath(attachmentId), {
    method: "PUT",
    headers: { "content-type": preview.type },
    body: preview,
    signal,
  });
