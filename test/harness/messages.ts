import { randomUUID } from "node:crypto";

import { isReactionSummaryList } from "../../src/shared/reactions";
import { isThreadSummary } from "../../src/shared/threads";
import type { HttpClient, HttpResponse } from "./http";

/** Generates a fresh client idempotency key for one send attempt. */
export function uniqueClientMessageId(): string {
  return randomUUID();
}

export interface MessageAuthorSummary {
  id: string;
  handle: string;
  displayName: string;
  avatar: { initials: string; color: string; imageUrl: string | null };
}

export interface ThreadSummaryShape {
  replyCount: number;
  lastReplyAt: string | null;
  lastReplyAuthor: MessageAuthorSummary | null;
  version: number;
}

/** Attachment metadata as returned in Message DTOs and upload responses. */
export interface AttachmentSummary {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
}

/** Validates one Mention reference; fails loudly when email-free display data is malformed. */
export function assertMentionSummary(
  response: HttpResponse,
  mention: Partial<MessageMentionSummary> | undefined,
): MessageMentionSummary {
  if (
    mention === undefined ||
    typeof mention.id !== "string" ||
    mention.id.length === 0 ||
    typeof mention.handle !== "string" ||
    !/^[a-z0-9_-]{2,32}$/.test(mention.handle) ||
    typeof mention.displayName !== "string" ||
    mention.displayName.length === 0 ||
    typeof mention.avatar?.initials !== "string" ||
    typeof mention.avatar?.color !== "string"
  ) {
    throw new Error(`Response is missing a valid Mention reference: ${response.bodyText}`);
  }
  // Mention references carry email-free display data only: exact keys, no email.
  if (Object.keys(mention).sort().join(",") !== "avatar,displayName,handle,id") {
    throw new Error(`Mention reference has unexpected fields: ${response.bodyText}`);
  }
  if (Object.keys(mention.avatar as object).sort().join(",") !== "color,imageUrl,initials") {
    throw new Error(`Mention reference Avatar has unexpected fields: ${response.bodyText}`);
  }
  return mention as MessageMentionSummary;
}

export interface ReactionSummaryShape {
  emoji: string;
  count: number;
  reactors: MessageAuthorSummary[];
  reactedByMe: boolean;
}

/** Email-free Member reference carried by one structured Message Mention. */
export type MessageMentionSummary = MessageAuthorSummary;

export interface MessageSummary {
  id: string;
  conversationId: string;
  sequence: number;
  author: MessageAuthorSummary;
  body: string;
  attachments: AttachmentSummary[];
  mentions: MessageMentionSummary[];
  clientMessageId: string;
  rootMessageId: string | null;
  thread: ThreadSummaryShape | null;
  reactions: ReactionSummaryShape[];
  reactionsVersion: number;
  /** Viewer-specific Thread participation for root Messages; false for Replies. */
  threadParticipant: boolean;
  /** Viewer-specific unread Reply count for participating root Messages; 0 otherwise. */
  unreadReplyCount: number;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

/** Validates one Attachment metadata object, failing loudly on missing fields. */
export function assertAttachmentSummary(
  response: HttpResponse,
  attachment: Partial<AttachmentSummary> | undefined,
): AttachmentSummary {
  if (
    attachment === undefined ||
    typeof attachment.id !== "string" ||
    attachment.id.length === 0 ||
    typeof attachment.filename !== "string" ||
    attachment.filename.length === 0 ||
    typeof attachment.contentType !== "string" ||
    attachment.contentType.length === 0 ||
    typeof attachment.byteSize !== "number" ||
    !Number.isInteger(attachment.byteSize) ||
    attachment.byteSize <= 0
  ) {
    throw new Error(`Response is missing valid Attachment metadata: ${response.bodyText}`);
  }
  return attachment as AttachmentSummary;
}

/**
 * Validates the canonical Message shape returned by Message reads and sends,
 * failing loudly with the raw response text when a field is missing.
 */
export function assertMessageSummary(
  response: HttpResponse,
  message: Partial<MessageSummary> | undefined,
): MessageSummary {
  if (
    message === undefined ||
    typeof message.id !== "string" ||
    typeof message.conversationId !== "string" ||
    typeof message.sequence !== "number" ||
    message.author === undefined ||
    typeof message.author !== "object" ||
    typeof message.author.id !== "string" ||
    typeof message.author.handle !== "string" ||
    typeof message.author.displayName !== "string" ||
    typeof message.author.avatar?.initials !== "string" ||
    typeof message.author.avatar?.color !== "string" ||
    typeof message.body !== "string" ||
    !Array.isArray(message.attachments) ||
    typeof message.clientMessageId !== "string" ||
    typeof message.createdAt !== "string" ||
    message.rootMessageId === undefined ||
    message.thread === undefined ||
    !Array.isArray(message.mentions) ||
    !isReactionSummaryList(message.reactions) ||
    typeof message.reactionsVersion !== "number" ||
    !Number.isInteger(message.reactionsVersion) ||
    message.reactionsVersion < 0 ||
    typeof message.threadParticipant !== "boolean" ||
    typeof message.unreadReplyCount !== "number" ||
    !Number.isInteger(message.unreadReplyCount) ||
    message.unreadReplyCount < 0 ||
    (message.rootMessageId !== null &&
      (message.threadParticipant || message.unreadReplyCount !== 0)) ||
    (!message.threadParticipant && message.unreadReplyCount !== 0) ||
    message.editedAt === undefined ||
    message.deletedAt === undefined
  ) {
    throw new Error(`Response is missing a canonical Message: ${response.bodyText}`);
  }
  message.attachments.forEach((attachment) => {
    assertAttachmentSummary(response, attachment);
  });
  const mentionIds = new Set<string>();
  message.mentions.forEach((mention) => {
    assertMentionSummary(response, mention);
    if (mentionIds.has(mention.id)) {
      throw new Error(`Response repeats a Mention reference: ${response.bodyText}`);
    }
    mentionIds.add(mention.id);
  });
  // A Tombstone never exposes Attachments, Reactions, or Mentions.
  if (message.deletedAt !== null && message.mentions.length > 0) {
    throw new Error(`Tombstone exposes Mentions: ${response.bodyText}`);
  }
  return message as MessageSummary;
}

export interface PostMessageOptions {
  body: string;
  clientMessageId?: string;
  /** Pending Attachment IDs to claim with this Message, in display order. */
  attachmentIds?: string[];
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
}

/** Posts one root Message through the real API; returns the raw response for negative tests. */
export function postMessage(
  client: HttpClient,
  conversationId: string,
  options: PostMessageOptions,
): Promise<HttpResponse> {
  return client.post(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
    json: {
      body: options.body,
      clientMessageId: options.clientMessageId ?? uniqueClientMessageId(),
      ...(options.attachmentIds !== undefined ? { attachmentIds: options.attachmentIds } : {}),
    },
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface SendMessageResult {
  response: HttpResponse;
  message: MessageSummary;
}

/** Builds the API path for one Message's edit/delete operations. */
export function messageItemPath(messageId: string): string {
  return `/api/messages/${encodeURIComponent(messageId)}`;
}

export interface EditMessageOptions {
  body: string;
  /** Overrides the Origin header; null omits it even for PATCH. */
  origin?: string | null;
  /** Extra body fields for negative tests (for example an immutable field). */
  extraFields?: Record<string, unknown>;
}

/** Sends one PATCH edit through the real API; returns the raw response for negative tests. */
export function patchMessage(
  client: HttpClient,
  messageId: string,
  options: EditMessageOptions,
): Promise<HttpResponse> {
  const { extraFields, ...rest } = options;
  return client.patch(messageItemPath(messageId), {
    json: { ...extraFields, body: rest.body },
    ...(rest.origin !== undefined ? { origin: rest.origin } : {}),
  });
}

export interface MessageMutationResult {
  response: HttpResponse;
  message: MessageSummary;
  /** Root Thread summary for an edited/deleted Reply; null for root Messages. */
  rootThread: ThreadSummaryShape | null;
}

function assertMutationRootThread(
  response: HttpResponse,
  rootThread: unknown,
): ThreadSummaryShape | null {
  if (rootThread === null) {
    return null;
  }
  if (!isThreadSummary(rootThread)) {
    throw new Error(`Response is missing a valid rootThread: ${response.bodyText}`);
  }
  return rootThread;
}

/**
 * Edits one Message as a fixture and returns the canonical edited Message.
 * Fails loudly unless the server answers 200; negative cases use
 * `patchMessage` directly.
 */
export async function editMessage(
  client: HttpClient,
  messageId: string,
  options: EditMessageOptions,
): Promise<MessageMutationResult> {
  const response = await patchMessage(client, messageId, options);
  if (response.status !== 200) {
    throw new Error(
      `Message edit of ${messageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{
    message?: Partial<MessageSummary>;
    rootThread?: unknown;
  }>();
  return {
    response,
    message: assertMessageSummary(response, body.message),
    rootThread: assertMutationRootThread(response, body.rootThread),
  };
}

export interface DeleteMessageOptions {
  /** Overrides the Origin header; null omits it even for DELETE. */
  origin?: string | null;
}

/** Sends one DELETE through the real API; returns the raw response for negative tests. */
export function requestDeleteMessage(
  client: HttpClient,
  messageId: string,
  options: DeleteMessageOptions = {},
): Promise<HttpResponse> {
  return client.delete(messageItemPath(messageId), {
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

/**
 * Deletes one Message as a fixture and returns the canonical Tombstone. Fails
 * loudly unless the server answers 200; negative cases use
 * `requestDeleteMessage` directly.
 */
export async function deleteMessage(
  client: HttpClient,
  messageId: string,
  options: DeleteMessageOptions = {},
): Promise<MessageMutationResult> {
  const response = await requestDeleteMessage(client, messageId, options);
  if (response.status !== 200) {
    throw new Error(
      `Message delete of ${messageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{
    message?: Partial<MessageSummary>;
    rootThread?: unknown;
  }>();
  return {
    response,
    message: assertMessageSummary(response, body.message),
    rootThread: assertMutationRootThread(response, body.rootThread),
  };
}

/**
 * Sends one root Message as a fixture and returns the canonical Message. Fails
 * loudly unless the server answers 201; retries and conflict cases use
 * `postMessage` directly.
 */
export async function sendMessage(
  client: HttpClient,
  conversationId: string,
  options: PostMessageOptions,
): Promise<SendMessageResult> {
  const response = await postMessage(client, conversationId, options);
  if (response.status !== 201) {
    throw new Error(
      `Message send to ${conversationId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ message?: Partial<MessageSummary> }>();
  return { response, message: assertMessageSummary(response, body.message) };
}

/** Builds the API path for one Message's Reaction collection. */
export function messageReactionsPath(messageId: string): string {
  return `${messageItemPath(messageId)}/reactions`;
}

/** Builds the URL-encoded API path for one `(Message, emoji)` own-Reaction removal. */
export function messageReactionPath(messageId: string, emoji: string): string {
  return `${messageReactionsPath(messageId)}/${encodeURIComponent(emoji)}`;
}

export interface PostReactionOptions {
  /** Raw emoji value; may be a non-emoji value in negative validation tests. */
  emoji: unknown;
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
  /** Extra body fields for negative tests. */
  extraFields?: Record<string, unknown>;
}

/** Posts one add-Reaction request through the real API; returns the raw response for negative tests. */
export function postReaction(
  client: HttpClient,
  messageId: string,
  options: PostReactionOptions,
): Promise<HttpResponse> {
  const { extraFields, ...rest } = options;
  return client.post(messageReactionsPath(messageId), {
    json: { ...extraFields, emoji: rest.emoji },
    ...(rest.origin !== undefined ? { origin: rest.origin } : {}),
  });
}

export interface DeleteReactionOptions {
  /** Overrides the Origin header; null omits it even for DELETE. */
  origin?: string | null;
}

/** Sends one remove-Reaction request through the real API; returns the raw response for negative tests. */
export function requestDeleteReaction(
  client: HttpClient,
  messageId: string,
  emoji: string,
  options: DeleteReactionOptions = {},
): Promise<HttpResponse> {
  return client.delete(messageReactionPath(messageId, emoji), {
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface ReactionMutationResult {
  response: HttpResponse;
  message: MessageSummary;
}

/**
 * Adds one Reaction as a fixture and returns the canonical Message carrying the
 * updated summary. Fails loudly unless the server answers 200; negative cases
 * use `postReaction` directly.
 */
export async function addReaction(
  client: HttpClient,
  messageId: string,
  emoji: string,
): Promise<ReactionMutationResult> {
  const response = await postReaction(client, messageId, { emoji });
  if (response.status !== 200) {
    throw new Error(
      `Reaction add of ${emoji} on ${messageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ message?: Partial<MessageSummary> }>();
  return { response, message: assertMessageSummary(response, body.message) };
}

/**
 * Removes one of the caller's own Reactions as a fixture and returns the
 * canonical Message carrying the updated summary. Fails loudly unless the
 * server answers 200; negative cases use `requestDeleteReaction` directly.
 */
export async function removeReaction(
  client: HttpClient,
  messageId: string,
  emoji: string,
): Promise<ReactionMutationResult> {
  const response = await requestDeleteReaction(client, messageId, emoji);
  if (response.status !== 200) {
    throw new Error(
      `Reaction remove of ${emoji} on ${messageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ message?: Partial<MessageSummary> }>();
  return { response, message: assertMessageSummary(response, body.message) };
}
