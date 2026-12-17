import type { ConversationSummary, Message } from "../../src/shared/api";
import { assertDmConversationSummary, assertMessageSummary } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";
import { uniqueClientMessageId } from "./messages";

export interface DmConversationSummaryResult {
  response: HttpResponse;
  conversation: ConversationSummary;
  message: Message;
}

/** Builds the API path for sending to a 1:1 DM with one recipient. */
export function dmMessagePath(recipientUserId: string): string {
  return `/api/dm/${encodeURIComponent(recipientUserId)}/messages`;
}

export interface PostDirectMessageOptions {
  body: string;
  clientMessageId?: string;
  /** Pending Attachment IDs to claim with this DM Message, in display order. */
  attachmentIds?: string[];
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
  /** Extra body fields for negative tests (for example a group-DM field). */
  extraFields?: Record<string, unknown>;
}

/** Posts one DM Message through the real API; returns the raw response for negative tests. */
export function postDirectMessage(
  client: HttpClient,
  recipientUserId: string,
  options: PostDirectMessageOptions,
): Promise<HttpResponse> {
  const { extraFields, ...rest } = options;
  return client.post(dmMessagePath(recipientUserId), {
    json: {
      ...extraFields,
      body: rest.body,
      clientMessageId: rest.clientMessageId ?? uniqueClientMessageId(),
      ...(rest.attachmentIds !== undefined ? { attachmentIds: rest.attachmentIds } : {}),
    },
    ...(rest.origin !== undefined ? { origin: rest.origin } : {}),
  });
}

/**
 * Sends one DM Message as a fixture and returns the canonical Conversation
 * summary and Message. Fails loudly unless the server answers 201; retries,
 * replays, and conflict cases use `postDirectMessage` directly.
 */
export async function sendDirectMessage(
  client: HttpClient,
  recipientUserId: string,
  options: PostDirectMessageOptions,
): Promise<DmConversationSummaryResult> {
  const response = await postDirectMessage(client, recipientUserId, options);
  if (response.status !== 201) {
    throw new Error(
      `DM send to ${recipientUserId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ conversation?: unknown; message?: unknown }>();
  return {
    response,
    conversation: assertDmConversationSummary(response, body.conversation),
    message: assertMessageSummary(response, body.message),
  };
}
