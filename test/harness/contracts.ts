/**
 * Central HTTP response contract assertions for the test harness.
 *
 * All DTO types come directly from `src/shared/api.ts`, and runtime checks
 * delegate to the shared canonical guards (`isAvatar`, `isMessageAuthorReference`,
 * `isThreadSummary`, `isReactionSummaryList`, `isReservedMentionHandle`) so
 * exact-key, Avatar `imageUrl`, and email-free invariants stay single-source.
 */
import {
  isNotificationPreferenceLevel,
  type AdminActor,
  type Attachment,
  type AuthSessionResponse,
  type Avatar,
  type Capabilities,
  type ChannelSummary,
  type ConversationNotificationPreferenceResponse,
  type ConversationPin,
  type ConversationReadState,
  type ConversationSummary,
  type DirectMessageSummary,
  type MemberDirectoryEntry,
  type MemberSummary,
  type MembershipSummary,
  type MentionConversationContext,
  type MentionItem,
  type MentionThreadContext,
  type Message,
  type MessageMention,
  type PasswordResetSummary,
  type PublicUser,
  type ReactionSummary,
  type ThreadReadState,
  type ThreadSummary,
  type WorkspaceSummary,
} from "../../src/shared/api";
import { isAvatar } from "../../src/shared/avatar";
import { isReservedMentionHandle } from "../../src/shared/mentions";
import { isReactionSummaryList } from "../../src/shared/reactions";
import { isMessageAuthorReference, isThreadSummary } from "../../src/shared/threads";
import type { HttpResponse } from "./http";

export type ContractResponse = Pick<HttpResponse, "bodyText">;

const CHANNEL_KEYS = [
  "archivedAt",
  "id",
  "isGeneral",
  "joined",
  "previousSlugs",
  "slug",
  "topic",
  "visibility",
] as const;
const CONVERSATION_PIN_KEYS = ["message", "pinnedAt", "pinnedBy", "rootSequence"] as const;
const DM_SUMMARY_KEYS = ["counterpart"] as const;
const GROUP_DM_SUMMARY_KEYS = ["counterpart", "group"] as const;
const CONVERSATION_KEYS = [
  "channel",
  "dm",
  "favoritedAt",
  "id",
  "kind",
  "lastActivityAt",
  "notificationPreference",
  "unreadCount",
  "unreadMentionCount",
  "unreadThreadReplyCount",
  "unreadThreads",
] as const;
const NOTIFICATION_PREFERENCE_KEYS = ["conversationId", "level"] as const;
const ATTACHMENT_KEYS = ["byteSize", "contentType", "filename", "id"] as const;
const MESSAGE_KEYS = [
  "attachments",
  "author",
  "body",
  "channelMention",
  "clientMessageId",
  "conversationId",
  "createdAt",
  "deletedAt",
  "editedAt",
  "id",
  "linkPreview",
  "linkPreviewVersion",
  "mentions",
  "reactions",
  "reactionsVersion",
  "rootMessageId",
  "sequence",
  "thread",
  "threadParticipant",
  "unreadReplyCount",
] as const;
const CONVERSATION_READ_STATE_KEYS = [
  "conversationId",
  "latestSequence",
  "markedUnread",
  "readRevision",
  "readSequence",
  "unreadCount",
  "unreadMentionCount",
] as const;
const THREAD_READ_STATE_KEYS = [
  "conversationId",
  "latestSequence",
  "markedUnread",
  "participant",
  "readRevision",
  "readSequence",
  "rootMessageId",
  "unreadMentionCount",
  "unreadReplyCount",
] as const;
const MENTION_CONVERSATION_KEYS = ["channel", "dm", "id", "kind"] as const;
const MENTION_THREAD_KEYS = ["rootAuthor", "rootDeleted", "rootExcerpt", "rootMessageId"] as const;
const MENTION_ITEM_KEYS = [
  "conversation",
  "mentionedAt",
  "message",
  "messageId",
  "thread",
  "unread",
] as const;
const PUBLIC_USER_KEYS = ["avatar", "createdAt", "displayName", "email", "handle", "id"] as const;
const MEMBERSHIP_KEYS = ["createdAt", "role", "status"] as const;
const WORKSPACE_KEYS = ["createdAt", "id", "name"] as const;
const CAPABILITY_KEYS = [
  "createChannels",
  "joinPublicChannels",
  "manageInvites",
  "manageMembers",
  "manageOwnProfile",
  "manageWorkspace",
  "moderatePublicChannels",
  "startDirectMessages",
] as const;
const AUTH_SESSION_KEYS = [
  "capabilities",
  "emailEnabled",
  "generalChannel",
  "membership",
  "user",
  "workspace",
] as const;
const ADMIN_ACTOR_KEYS = ["displayName", "handle", "id"] as const;
const PASSWORD_RESET_KEYS = [
  "createdAt",
  "createdBy",
  "expiresAt",
  "id",
  "revokedAt",
  "status",
  "usedAt",
  "userId",
] as const;
const MEMBER_SUMMARY_KEYS = [
  "adminIssuedReset",
  "avatar",
  "createdAt",
  "displayName",
  "email",
  "handle",
  "id",
  "joinedAt",
  "passwordReset",
  "role",
  "status",
  "updatedAt",
] as const;

const ONE_TIME_TOKEN_STATUSES = new Set(["pending", "used", "revoked", "expired"]);
const HANDLE_PATTERN = /^[a-z0-9_-]{2,32}$/;

function fail(response: ContractResponse, message: string): never {
  throw new Error(`${message}: ${response.bodyText}`);
}

function assertRecordWithExactKeys(
  response: ContractResponse,
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(response, `Response is missing a valid ${label}`);
  }
  const record = value as Record<string, unknown>;
  const ownKeys = Object.keys(record);
  if (ownKeys.length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) {
    fail(response, `${label} has unexpected fields`);
  }
  return record;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function assertAvatar(response: ContractResponse, value: unknown): Avatar {
  if (!isAvatar(value)) {
    fail(response, "Response is missing a valid Avatar");
  }
  return value;
}

/** Validates an email-free Member reference (`MemberDirectoryEntry` / `MessageAuthor`). */
export function assertMemberDirectoryEntry(
  response: ContractResponse,
  value: unknown,
): MemberDirectoryEntry {
  if (!isMessageAuthorReference(value)) {
    fail(response, "Response is missing a valid email-free Member reference");
  }
  return value;
}

export function assertChannelSummary(response: ContractResponse, value: unknown): ChannelSummary {
  const record = assertRecordWithExactKeys(response, value, CHANNEL_KEYS, "Channel summary");
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.slug) ||
    (record.visibility !== "public" && record.visibility !== "private") ||
    typeof record.isGeneral !== "boolean" ||
    typeof record.joined !== "boolean" ||
    !isNullableString(record.topic) ||
    (typeof record.topic === "string" &&
      (Array.from(record.topic).length < 1 || Array.from(record.topic).length > 250)) ||
    !isNullableString(record.archivedAt) ||
    !Array.isArray(record.previousSlugs) ||
    !record.previousSlugs.every(
      (previous: Record<string, unknown> | null) =>
        isNonEmptyString(previous?.slug) && isNonEmptyString(previous?.until),
    )
  ) {
    fail(response, "Response is missing a valid Channel summary");
  }
  return record as unknown as ChannelSummary;
}

export function assertConversationPin(response: ContractResponse, value: unknown): ConversationPin {
  const record = assertRecordWithExactKeys(
    response,
    value,
    CONVERSATION_PIN_KEYS,
    "Conversation Pin",
  );
  if (
    typeof record.pinnedAt !== "string" ||
    !Number.isFinite(Date.parse(record.pinnedAt)) ||
    (record.rootSequence !== null &&
      (typeof record.rootSequence !== "number" ||
        !Number.isInteger(record.rootSequence) ||
        record.rootSequence < 1))
  ) {
    fail(response, "Response is missing a valid Conversation Pin");
  }
  const message = assertMessageSummary(response, record.message);
  if (message.deletedAt !== null) {
    fail(response, "Conversation Pin exposed a Tombstone");
  }
  if (message.rootMessageId === null && record.rootSequence !== null) {
    fail(response, "Root Conversation Pin must have null rootSequence");
  }
  if (message.rootMessageId !== null && record.rootSequence === null) {
    fail(response, "Reply Conversation Pin must include parent rootSequence");
  }
  assertMemberDirectoryEntry(response, record.pinnedBy);
  return record as unknown as ConversationPin;
}

export function assertDirectMessageSummary(
  response: ContractResponse,
  value: unknown,
): DirectMessageSummary {
  if ((value as { counterpart?: unknown } | null)?.counterpart === null) {
    const { group } = assertRecordWithExactKeys(
      response,
      value,
      GROUP_DM_SUMMARY_KEYS,
      "group DM summary",
    );
    if (!Array.isArray(group) || group.length < 2) {
      fail(response, "A group DM summary must list at least two other people");
    }
    group.forEach((member) => assertMemberDirectoryEntry(response, member));
    return value as unknown as DirectMessageSummary;
  }
  const record = assertRecordWithExactKeys(response, value, DM_SUMMARY_KEYS, "DM summary");
  assertMemberDirectoryEntry(response, record.counterpart);
  return record as unknown as DirectMessageSummary;
}

export function assertConversationSummary(
  response: ContractResponse,
  value: unknown,
): ConversationSummary {
  const record = assertRecordWithExactKeys(
    response,
    value,
    CONVERSATION_KEYS,
    "Conversation summary",
  );
  if (
    !isNonEmptyString(record.id) ||
    (record.kind !== "channel" && record.kind !== "dm") ||
    !isNullableString(record.lastActivityAt) ||
    !isNonNegativeInteger(record.unreadCount) ||
    !isNonNegativeInteger(record.unreadMentionCount) ||
    !isNonNegativeInteger(record.unreadThreadReplyCount) ||
    !Array.isArray(record.unreadThreads) ||
    !record.unreadThreads.every(isNonEmptyString) ||
    !isNotificationPreferenceLevel(record.notificationPreference) ||
    !isNullableString(record.favoritedAt)
  ) {
    fail(response, "Response is missing a valid Conversation summary");
  }
  if (record.kind === "channel") {
    if (record.dm !== null) {
      fail(response, "Channel Conversation summary must not carry DM metadata");
    }
    const channel = assertChannelSummary(response, record.channel);
    if (channel.id !== record.id) {
      fail(response, "Channel Conversation summary ID does not match");
    }
  } else {
    if (record.channel !== null) {
      fail(response, "DM Conversation summary must not carry Channel metadata");
    }
    assertDirectMessageSummary(response, record.dm);
  }
  return record as unknown as ConversationSummary;
}

export function assertDmConversationSummary(
  response: ContractResponse,
  value: unknown,
): ConversationSummary {
  const conversation = assertConversationSummary(response, value);
  if (conversation.kind !== "dm" || conversation.dm === null) {
    fail(response, "Response is missing a DM Conversation summary");
  }
  return conversation;
}

export function assertNotificationPreferenceResponse(
  response: ContractResponse,
  value: unknown,
): ConversationNotificationPreferenceResponse {
  const record = assertRecordWithExactKeys(
    response,
    value,
    NOTIFICATION_PREFERENCE_KEYS,
    "Notification preference response",
  );
  if (!isNonEmptyString(record.conversationId) || !isNotificationPreferenceLevel(record.level)) {
    fail(response, "Response is missing a valid Notification preference");
  }
  return record as unknown as ConversationNotificationPreferenceResponse;
}

export function assertAttachmentSummary(response: ContractResponse, value: unknown): Attachment {
  const record = assertRecordWithExactKeys(
    response,
    value,
    [
      ...ATTACHMENT_KEYS,
      ...["voiceDurationMs", "preview"].filter((key) => typeof value === "object" && value !== null && key in value),
    ],
    "Attachment",
  );
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.filename) ||
    !isNonEmptyString(record.contentType) ||
    typeof record.byteSize !== "number" ||
    !Number.isInteger(record.byteSize) ||
    record.byteSize <= 0
  ) {
    fail(response, "Response is missing valid Attachment metadata");
  }
  return record as unknown as Attachment;
}

export function assertMentionSummary(response: ContractResponse, value: unknown): MessageMention {
  const member = assertMemberDirectoryEntry(response, value);
  if (!HANDLE_PATTERN.test(member.handle) || isReservedMentionHandle(member.handle)) {
    fail(response, "Response is missing a valid Mention reference");
  }
  return member;
}

export function assertThreadSummary(response: ContractResponse, value: unknown): ThreadSummary {
  if (!isThreadSummary(value)) {
    fail(response, "Response is missing a valid Thread summary");
  }
  return value;
}

export function assertReactionSummaryList(
  response: ContractResponse,
  value: unknown,
): ReactionSummary[] {
  if (!isReactionSummaryList(value)) {
    fail(response, "Response is missing a valid Reaction summary list");
  }
  return value;
}

export function assertMessageSummary(response: ContractResponse, value: unknown): Message {
  const record = assertRecordWithExactKeys(
    response,
    value,
    typeof value === "object" && value !== null && "poll" in value ? [...MESSAGE_KEYS, "poll"] : MESSAGE_KEYS,
    "Message",
  );
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.conversationId) ||
    typeof record.sequence !== "number" ||
    typeof record.body !== "string" ||
    !Array.isArray(record.attachments) ||
    !Array.isArray(record.mentions) ||
    typeof record.clientMessageId !== "string" ||
    !isNullableString(record.rootMessageId) ||
    !isNonNegativeInteger(record.reactionsVersion) ||
    !isNonNegativeInteger(record.linkPreviewVersion) ||
    !(record.linkPreview === null || typeof record.linkPreview === "object") ||
    typeof record.threadParticipant !== "boolean" ||
    !isNonNegativeInteger(record.unreadReplyCount) ||
    !isNonEmptyString(record.createdAt) ||
    !isNullableString(record.editedAt) ||
    !isNullableString(record.deletedAt)
  ) {
    fail(response, "Response is missing a canonical Message");
  }
  assertMemberDirectoryEntry(response, record.author);
  if (record.rootMessageId === null) {
    assertThreadSummary(response, record.thread);
    if (!record.threadParticipant && record.unreadReplyCount !== 0) {
      fail(response, "Non-participant root Message cannot have unread Replies");
    }
  } else {
    if (record.thread !== null || record.threadParticipant || record.unreadReplyCount !== 0) {
      fail(response, "Reply Message carries invalid Thread metadata");
    }
  }
  const reactions = assertReactionSummaryList(response, record.reactions);
  for (const attachment of record.attachments) {
    assertAttachmentSummary(response, attachment);
  }
  const mentionIds = new Set<string>();
  const mentionHandles = new Set<string>();
  for (const rawMention of record.mentions) {
    const mention = assertMentionSummary(response, rawMention);
    if (mentionIds.has(mention.id) || mentionHandles.has(mention.handle)) {
      fail(response, "Response repeats a Mention reference");
    }
    mentionIds.add(mention.id);
    mentionHandles.add(mention.handle);
  }
  if (!["channel", "here", null].includes(record.channelMention as string | null)) {
    fail(response, "Message carries an unknown Channel-wide Mention");
  }
  if (
    record.channelMention !== null &&
    (record.rootMessageId !== null || record.deletedAt !== null)
  ) {
    fail(response, "Only a live root Message carries a Channel-wide Mention");
  }
  if (
    record.deletedAt !== null &&
    (record.body !== "" ||
      record.attachments.length > 0 ||
      reactions.length > 0 ||
      record.mentions.length > 0)
  ) {
    fail(response, "Tombstone Message exposes content or relations");
  }
  return record as unknown as Message;
}

export function assertConversationReadState(
  response: ContractResponse,
  value: unknown,
): ConversationReadState {
  const record = assertRecordWithExactKeys(
    response,
    value,
    CONVERSATION_READ_STATE_KEYS,
    "Conversation read state",
  );
  if (
    !isNonEmptyString(record.conversationId) ||
    !isNonNegativeInteger(record.readSequence) ||
    !isNonNegativeInteger(record.latestSequence) ||
    record.readSequence > record.latestSequence ||
    !isNonNegativeInteger(record.readRevision) ||
    typeof record.markedUnread !== "boolean" ||
    !isNonNegativeInteger(record.unreadCount) ||
    !isNonNegativeInteger(record.unreadMentionCount)
  ) {
    fail(response, "Response is missing a valid Conversation read state");
  }
  return record as unknown as ConversationReadState;
}

export function assertThreadReadState(
  response: ContractResponse,
  value: unknown,
): ThreadReadState {
  const record = assertRecordWithExactKeys(
    response,
    value,
    THREAD_READ_STATE_KEYS,
    "Thread read state",
  );
  if (
    !isNonEmptyString(record.conversationId) ||
    !isNonEmptyString(record.rootMessageId) ||
    typeof record.participant !== "boolean" ||
    !isNonNegativeInteger(record.readRevision) ||
    typeof record.markedUnread !== "boolean" ||
    !isNonNegativeInteger(record.latestSequence) ||
    !isNonNegativeInteger(record.unreadReplyCount) ||
    !isNonNegativeInteger(record.unreadMentionCount)
  ) {
    fail(response, "Response is missing a valid Thread read state");
  }
  if (!record.participant) {
    if (
      record.readSequence !== null ||
      record.unreadReplyCount !== 0 ||
      record.unreadMentionCount !== 0
    ) {
      fail(response, "Non-participant Thread state must be empty");
    }
  } else if (
    !isNonNegativeInteger(record.readSequence) ||
    record.readSequence > record.latestSequence
  ) {
    fail(response, "Participant Thread readSequence is invalid");
  }
  return record as unknown as ThreadReadState;
}

function assertMentionConversationContext(
  response: ContractResponse,
  value: unknown,
): MentionConversationContext {
  const record = assertRecordWithExactKeys(
    response,
    value,
    MENTION_CONVERSATION_KEYS,
    "Mention Conversation context",
  );
  if (!isNonEmptyString(record.id) || (record.kind !== "channel" && record.kind !== "dm")) {
    fail(response, "Mention item is missing valid Conversation context");
  }
  if (record.kind === "channel") {
    if (record.dm !== null) {
      fail(response, "Mention Channel context must not carry DM data");
    }
    const channel = assertChannelSummary(response, record.channel);
    if (!channel.joined || channel.id !== record.id) {
      fail(response, "Mention Channel context is malformed");
    }
  } else {
    if (record.channel !== null) {
      fail(response, "Mention DM context must not carry Channel data");
    }
    assertDirectMessageSummary(response, record.dm);
  }
  return record as unknown as MentionConversationContext;
}

function assertMentionThreadContext(
  response: ContractResponse,
  value: unknown,
  message: Message,
): MentionThreadContext | null {
  if (message.rootMessageId === null) {
    if (value !== null) {
      fail(response, "Root Mention must not carry Thread context");
    }
    return null;
  }
  const record = assertRecordWithExactKeys(
    response,
    value,
    MENTION_THREAD_KEYS,
    "Mention Thread context",
  );
  if (
    record.rootMessageId !== message.rootMessageId ||
    typeof record.rootExcerpt !== "string" ||
    typeof record.rootDeleted !== "boolean"
  ) {
    fail(response, "Reply Mention is missing valid Thread context");
  }
  assertMemberDirectoryEntry(response, record.rootAuthor);
  return record as unknown as MentionThreadContext;
}

export function assertMentionItem(response: ContractResponse, value: unknown): MentionItem {
  const record = assertRecordWithExactKeys(response, value, MENTION_ITEM_KEYS, "Mention item");
  if (
    !isNonEmptyString(record.messageId) ||
    typeof record.mentionedAt !== "string" ||
    !Number.isFinite(Date.parse(record.mentionedAt)) ||
    typeof record.unread !== "boolean"
  ) {
    fail(response, "Response is missing a valid Mention item");
  }
  const message = assertMessageSummary(response, record.message);
  if (message.id !== record.messageId) {
    fail(response, "Mention item messageId does not match its Message");
  }
  if (message.deletedAt !== null) {
    fail(response, "Mentions view exposed a Tombstone");
  }
  const conversation = assertMentionConversationContext(response, record.conversation);
  if (conversation.id !== message.conversationId) {
    fail(response, "Mention Conversation context does not match its Message");
  }
  assertMentionThreadContext(response, record.thread, message);
  return record as unknown as MentionItem;
}

function assertAdminActor(response: ContractResponse, value: unknown): AdminActor {
  const record = assertRecordWithExactKeys(response, value, ADMIN_ACTOR_KEYS, "Admin actor");
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.handle) ||
    !isNonEmptyString(record.displayName)
  ) {
    fail(response, "Response is missing a valid Admin actor");
  }
  return record as unknown as AdminActor;
}

function assertPasswordResetSummary(
  response: ContractResponse,
  value: unknown,
): PasswordResetSummary {
  const record = assertRecordWithExactKeys(
    response,
    value,
    PASSWORD_RESET_KEYS,
    "Password reset summary",
  );
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.userId) ||
    typeof record.status !== "string" ||
    !ONE_TIME_TOKEN_STATUSES.has(record.status) ||
    !isNonEmptyString(record.createdAt) ||
    !isNonEmptyString(record.expiresAt) ||
    !isNullableString(record.usedAt) ||
    !isNullableString(record.revokedAt)
  ) {
    fail(response, "Response is missing a valid Password reset summary");
  }
  assertAdminActor(response, record.createdBy);
  return record as unknown as PasswordResetSummary;
}

export function assertPublicUser(response: ContractResponse, value: unknown): PublicUser {
  const record = assertRecordWithExactKeys(response, value, PUBLIC_USER_KEYS, "Public user");
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.email) ||
    !isNonEmptyString(record.handle) ||
    !isNonEmptyString(record.displayName) ||
    !isNonEmptyString(record.createdAt)
  ) {
    fail(response, "Response is missing a valid PublicUser");
  }
  assertAvatar(response, record.avatar);
  return record as unknown as PublicUser;
}

export function assertMemberSummary(response: ContractResponse, value: unknown): MemberSummary {
  const record = assertRecordWithExactKeys(response, value, MEMBER_SUMMARY_KEYS, "Member summary");
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.email) ||
    !isNonEmptyString(record.handle) ||
    !isNonEmptyString(record.displayName) ||
    (record.role !== "admin" && record.role !== "member") ||
    (record.status !== "active" && record.status !== "deactivated") ||
    !isNonEmptyString(record.createdAt) ||
    !isNonEmptyString(record.joinedAt) ||
    !isNonEmptyString(record.updatedAt)
  ) {
    fail(response, "Response is missing a valid MemberSummary");
  }
  assertAvatar(response, record.avatar);
  if (record.passwordReset !== null) {
    assertPasswordResetSummary(response, record.passwordReset);
  }
  if (record.adminIssuedReset !== null) {
    assertPasswordResetSummary(response, record.adminIssuedReset);
  }
  return record as unknown as MemberSummary;
}

export function assertAuthSessionResponse(
  response: ContractResponse,
  value: unknown,
): AuthSessionResponse {
  const record = assertRecordWithExactKeys(response, value, AUTH_SESSION_KEYS, "Auth session");
  assertPublicUser(response, record.user);
  const membership = assertRecordWithExactKeys(
    response,
    record.membership,
    MEMBERSHIP_KEYS,
    "Membership summary",
  );
  if (
    (membership.role !== "admin" && membership.role !== "member") ||
    (membership.status !== "active" && membership.status !== "deactivated") ||
    !isNonEmptyString(membership.createdAt)
  ) {
    fail(response, "Response is missing a valid MembershipSummary");
  }
  const workspace = assertRecordWithExactKeys(
    response,
    record.workspace,
    WORKSPACE_KEYS,
    "Workspace summary",
  );
  if (
    !isNonEmptyString(workspace.id) ||
    !isNonEmptyString(workspace.name) ||
    !isNonEmptyString(workspace.createdAt)
  ) {
    fail(response, "Response is missing a valid WorkspaceSummary");
  }
  assertChannelSummary(response, record.generalChannel);
  if (typeof record.emailEnabled !== "boolean") {
    fail(response, "Response is missing a boolean emailEnabled");
  }
  const capabilities = assertRecordWithExactKeys(
    response,
    record.capabilities,
    CAPABILITY_KEYS,
    "Capabilities",
  );
  if (!CAPABILITY_KEYS.every((key) => typeof capabilities[key] === "boolean")) {
    fail(response, "Response is missing valid Capabilities");
  }
  // Keep explicit type bindings for MembershipSummary / WorkspaceSummary / Capabilities checked above.
  void (membership as unknown as MembershipSummary);
  void (workspace as unknown as WorkspaceSummary);
  void (capabilities as unknown as Capabilities);
  return record as unknown as AuthSessionResponse;
}
