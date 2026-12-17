import { randomUUID } from "node:crypto";

import type { Message, ThreadSummary } from "../../src/shared/api";
import { assertMessageSummary, assertThreadSummary } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";

/** Generates a fresh client idempotency key for one send attempt. */
export function uniqueClientMessageId(): string {
  return randomUUID();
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
  message: Message;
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
  message: Message;
  /** Root Thread summary for an edited/deleted Reply; null for root Messages. */
  rootThread: ThreadSummary | null;
}

function assertMutationRootThread(
  response: HttpResponse,
  rootThread: unknown,
): ThreadSummary | null {
  return rootThread === null ? null : assertThreadSummary(response, rootThread);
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
  const body = response.json<{ message?: unknown; rootThread?: unknown }>();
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
  const body = response.json<{ message?: unknown; rootThread?: unknown }>();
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
  const body = response.json<{ message?: unknown }>();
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
  message: Message;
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
  const body = response.json<{ message?: unknown }>();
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
  const body = response.json<{ message?: unknown }>();
  return { response, message: assertMessageSummary(response, body.message) };
}
