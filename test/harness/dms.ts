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
  return createdDirectMessage(
    await postDirectMessage(client, recipientUserId, options),
    recipientUserId,
  );
}

/** Posts one Message to the group DM with `recipientUserIds`; returns the raw response. */
export function postGroupMessage(
  client: HttpClient,
  recipientUserIds: unknown,
  options: Omit<PostDirectMessageOptions, "extraFields">,
): Promise<HttpResponse> {
  const { origin, clientMessageId = uniqueClientMessageId(), ...message } = options;
  return client.post("/api/group-dms/messages", {
    json: { recipientUserIds, clientMessageId, ...message },
    ...(origin !== undefined ? { origin } : {}),
  });
}

/** Sends one group DM Message as a fixture. Fails loudly unless the server answers 201. */
export async function sendGroupMessage(
  client: HttpClient,
  recipientUserIds: readonly string[],
  body: string,
): Promise<DmConversationSummaryResult> {
  return createdDirectMessage(
    await postGroupMessage(client, recipientUserIds, { body }),
    recipientUserIds.join(", "),
  );
}

function createdDirectMessage(response: HttpResponse, recipients: string): DmConversationSummaryResult {
  if (response.status !== 201) {
    throw new Error(
      `DM send to ${recipients} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ conversation?: unknown; message?: unknown }>();
  return {
    response,
    conversation: assertDmConversationSummary(response, body.conversation),
    message: assertMessageSummary(response, body.message),
  };
}
