import type { HttpClient, HttpResponse } from "./http";
import { uniqueClientMessageId, type MessageSummary } from "./messages";

/** Email-free display data for the other participant in a 1:1 DM. */
export interface DmCounterpartSummary {
  id: string;
  handle: string;
  displayName: string;
  avatar: { initials: string; color: string };
}

export interface DmConversationSummary {
  id: string;
  kind: "dm";
  channel: null;
  dm: { counterpart: DmCounterpartSummary };
  lastActivityAt: string | null;
  unreadCount: number;
  unreadMentionCount: number;
}

export interface DmConversationSummaryResult {
  response: HttpResponse;
  conversation: DmConversationSummary;
  message: MessageSummary;
}

export interface ChannelSummaryShape {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

export interface ConversationSummaryEntry {
  id: string;
  kind: "channel" | "dm";
  channel: ChannelSummaryShape | null;
  dm: { counterpart: DmCounterpartSummary } | null;
  lastActivityAt: string | null;
  unreadCount: number;
  unreadMentionCount: number;
}

/** Builds the API path for sending to a 1:1 DM with one recipient. */
export function dmMessagePath(recipientUserId: string): string {
  return `/api/dm/${encodeURIComponent(recipientUserId)}/messages`;
}

export interface PostDirectMessageOptions {
  body: string;
  clientMessageId?: string;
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
    },
    ...(rest.origin !== undefined ? { origin: rest.origin } : {}),
  });
}

function assertDmConversationSummary(
  response: HttpResponse,
  conversation: Partial<DmConversationSummary> | undefined,
): DmConversationSummary {
  if (
    conversation === undefined ||
    typeof conversation.id !== "string" ||
    conversation.kind !== "dm" ||
    conversation.channel !== null ||
    conversation.dm === undefined ||
    conversation.dm === null ||
    typeof conversation.dm !== "object" ||
    typeof conversation.dm.counterpart?.id !== "string" ||
    typeof conversation.dm.counterpart?.handle !== "string" ||
    typeof conversation.dm.counterpart?.displayName !== "string" ||
    typeof conversation.dm.counterpart?.avatar?.initials !== "string" ||
    typeof conversation.dm.counterpart?.avatar?.color !== "string" ||
    (conversation.lastActivityAt !== null && typeof conversation.lastActivityAt !== "string") ||
    typeof conversation.unreadCount !== "number" ||
    typeof conversation.unreadMentionCount !== "number"
  ) {
    throw new Error(`DM send response is missing a DM Conversation summary: ${response.bodyText}`);
  }
  return conversation as DmConversationSummary;
}

function assertCanonicalMessage(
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
    typeof message.clientMessageId !== "string" ||
    typeof message.createdAt !== "string" ||
    message.rootMessageId === undefined ||
    message.editedAt === undefined ||
    message.deletedAt === undefined
  ) {
    throw new Error(`DM send response is missing a canonical Message: ${response.bodyText}`);
  }
  return message as MessageSummary;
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
  const body = response.json<{
    conversation?: Partial<DmConversationSummary>;
    message?: Partial<MessageSummary>;
  }>();
  return {
    response,
    conversation: assertDmConversationSummary(response, body.conversation),
    message: assertCanonicalMessage(response, body.message),
  };
}

/** Reads the acting Member's sidebar Conversation summaries. */
export async function readConversations(client: HttpClient): Promise<ConversationSummaryEntry[]> {
  const response = await client.get("/api/conversations");
  if (response.status !== 200) {
    throw new Error(`Conversation list failed with HTTP ${response.status}: ${response.bodyText}`);
  }
  const body = response.json<{ conversations?: ConversationSummaryEntry[] }>();
  if (!Array.isArray(body.conversations)) {
    throw new Error(`Conversation list response is missing conversations: ${response.bodyText}`);
  }
  return body.conversations;
}
