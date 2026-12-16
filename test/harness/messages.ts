import { randomUUID } from "node:crypto";

import type { HttpClient, HttpResponse } from "./http";

/** Generates a fresh client idempotency key for one send attempt. */
export function uniqueClientMessageId(): string {
  return randomUUID();
}

export interface MessageSummary {
  id: string;
  conversationId: string;
  sequence: number;
  author: {
    id: string;
    handle: string;
    displayName: string;
    avatar: { initials: string; color: string };
  };
  body: string;
  clientMessageId: string;
  rootMessageId: string | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface PostMessageOptions {
  body: string;
  clientMessageId?: string;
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
    },
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface SendMessageResult {
  response: HttpResponse;
  message: MessageSummary;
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
  const message = body.message;
  if (
    message === undefined ||
    typeof message.id !== "string" ||
    typeof message.conversationId !== "string" ||
    typeof message.sequence !== "number" ||
    message.author === undefined ||
    typeof message.author !== "object" ||
    typeof message.body !== "string" ||
    typeof message.clientMessageId !== "string" ||
    typeof message.createdAt !== "string" ||
    message.rootMessageId === undefined ||
    message.editedAt === undefined ||
    message.deletedAt === undefined
  ) {
    throw new Error(`Message send response is missing a canonical Message: ${response.bodyText}`);
  }
  return { response, message: message as MessageSummary };
}
