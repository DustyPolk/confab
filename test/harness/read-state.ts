import type { ConversationReadState, ThreadReadState } from "../../src/shared/api";
import { assertConversationReadState, assertThreadReadState } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";

export interface ConversationReadResult {
  response: HttpResponse;
  readState: ConversationReadState;
}

export interface ThreadReadResult {
  response: HttpResponse;
  threadState: ThreadReadState;
}

/** Builds the API path for advancing the acting Member's Conversation read position. */
export function conversationReadPath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/read`;
}

/** Builds the API path for advancing the acting Member's Thread read position. */
export function threadReadPath(conversationId: string, rootMessageId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}/read`;
}

export interface ReadPositionOptions {
  /** Explicit sequence to submit; omitted sends `{}` (advance to the newest Message). */
  sequence?: number | null;
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
  /** Sends this raw JSON body instead of building one from `sequence` (negative tests). */
  body?: Record<string, unknown>;
}

function readBody(options: ReadPositionOptions): Record<string, unknown> {
  if (options.body !== undefined) {
    return options.body;
  }
  if (options.sequence === undefined) {
    return {};
  }
  return { sequence: options.sequence };
}

/** Posts one Conversation read through the real API; returns the raw response for negative tests. */
export function postConversationRead(
  client: HttpClient,
  conversationId: string,
  options: ReadPositionOptions = {},
): Promise<HttpResponse> {
  return client.post(conversationReadPath(conversationId), {
    json: readBody(options),
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

/** Posts one Thread read through the real API; returns the raw response for negative tests. */
export function postThreadRead(
  client: HttpClient,
  conversationId: string,
  rootMessageId: string,
  options: ReadPositionOptions = {},
): Promise<HttpResponse> {
  return client.post(threadReadPath(conversationId, rootMessageId), {
    json: readBody(options),
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

/** Advances the acting Member's Conversation read position as a fixture (expects 200). */
export async function markConversationRead(
  client: HttpClient,
  conversationId: string,
  options: ReadPositionOptions = {},
): Promise<ConversationReadResult> {
  const response = await postConversationRead(client, conversationId, options);
  if (response.status !== 200) {
    throw new Error(
      `Conversation read for ${conversationId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ readState?: unknown }>();
  return {
    response,
    readState: assertConversationReadState(response, body.readState),
  };
}

/** Advances the acting Member's Thread read position as a fixture (expects 200). */
export async function markThreadRead(
  client: HttpClient,
  conversationId: string,
  rootMessageId: string,
  options: ReadPositionOptions = {},
): Promise<ThreadReadResult> {
  const response = await postThreadRead(client, conversationId, rootMessageId, options);
  if (response.status !== 200) {
    throw new Error(
      `Thread read for ${rootMessageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ threadState?: unknown }>();
  return {
    response,
    threadState: assertThreadReadState(response, body.threadState),
  };
}
