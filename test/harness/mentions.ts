import type { HttpClient, HttpResponse } from "./http";
import {
  assertMessageSummary,
  type MessageAuthorSummary,
  type MessageSummary,
} from "./messages";

/** Channel context carried by one Mentions-view item (email-free). */
export interface MentionChannelContextSummary {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

/** DM context carried by one Mentions-view item: counterpart display data only. */
export interface MentionDmContextSummary {
  counterpart: MessageAuthorSummary;
}

export interface MentionConversationContextSummary {
  id: string;
  kind: "channel" | "dm";
  channel: MentionChannelContextSummary | null;
  dm: MentionDmContextSummary | null;
}

/** Root Message context carried by Reply Mentions; null for root Mentions. */
export interface MentionThreadContextSummary {
  rootMessageId: string;
  rootAuthor: MessageAuthorSummary;
  rootExcerpt: string;
  rootDeleted: boolean;
}

/**
 * One direct Mention as returned by GET /api/mentions: the canonical
 * viewer-specific Message, its Conversation and (for Replies) Thread context,
 * the Mention creation instant, and derived read/unread state.
 */
export interface MentionItemSummary {
  messageId: string;
  mentionedAt: string;
  unread: boolean;
  conversation: MentionConversationContextSummary;
  thread: MentionThreadContextSummary | null;
  message: MessageSummary;
}

export interface MentionListResult {
  response: HttpResponse;
  mentions: MentionItemSummary[];
  nextCursor: string | null;
}

const MENTION_ITEM_KEYS = [
  "conversation",
  "mentionedAt",
  "message",
  "messageId",
  "thread",
  "unread",
];
const MENTION_CONVERSATION_KEYS = ["channel", "dm", "id", "kind"];
const MENTION_CHANNEL_KEYS = ["id", "isGeneral", "joined", "slug", "visibility"];
const MENTION_THREAD_KEYS = ["rootAuthor", "rootDeleted", "rootExcerpt", "rootMessageId"];

export interface MentionQueryOptions {
  before?: string | null;
  limit?: string | number | null;
}

/** Builds the API path for GET /api/mentions with optional cursor/limit query. */
export function mentionsPath(options: MentionQueryOptions = {}): string {
  const params = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    params.set("before", options.before);
  }
  if (options.limit !== undefined && options.limit !== null) {
    params.set("limit", String(options.limit));
  }
  const query = params.toString();
  return query.length > 0 ? `/api/mentions?${query}` : "/api/mentions";
}

/** Requests GET /api/mentions through the real API; returns the raw response for negative tests. */
export function requestMentions(
  client: HttpClient,
  options: MentionQueryOptions & { signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  return client.get(mentionsPath(options), { signal: options.signal });
}

function assertMentionContext(
  response: HttpResponse,
  context: Partial<MentionConversationContextSummary> | undefined,
): MentionConversationContextSummary {
  if (
    context === undefined ||
    typeof context.id !== "string" ||
    context.id.length === 0 ||
    (context.kind !== "channel" && context.kind !== "dm") ||
    context.channel === undefined ||
    context.dm === undefined
  ) {
    throw new Error(`Mention item is missing Conversation context: ${response.bodyText}`);
  }
  if (Object.keys(context).sort().join(",") !== MENTION_CONVERSATION_KEYS.join(",")) {
    throw new Error(`Mention Conversation context has unexpected fields: ${response.bodyText}`);
  }
  if (context.kind === "channel") {
    const channel = context.channel;
    if (
      channel === null ||
      context.dm !== null ||
      typeof channel.id !== "string" ||
      typeof channel.slug !== "string" ||
      (channel.visibility !== "public" && channel.visibility !== "private") ||
      typeof channel.isGeneral !== "boolean" ||
      channel.joined !== true
    ) {
      throw new Error(`Mention Channel context is malformed: ${response.bodyText}`);
    }
    if (Object.keys(channel).sort().join(",") !== MENTION_CHANNEL_KEYS.join(",")) {
      throw new Error(`Mention Channel context has unexpected fields: ${response.bodyText}`);
    }
    if (channel.id !== context.id) {
      throw new Error(`Mention Channel context ID does not match: ${response.bodyText}`);
    }
  } else {
    const dm = context.dm;
    if (
      dm === null ||
      context.channel !== null ||
      typeof dm.counterpart?.id !== "string" ||
      typeof dm.counterpart?.handle !== "string" ||
      typeof dm.counterpart?.displayName !== "string" ||
      typeof dm.counterpart?.avatar?.initials !== "string" ||
      typeof dm.counterpart?.avatar?.color !== "string"
    ) {
      throw new Error(`Mention DM context is malformed: ${response.bodyText}`);
    }
  }
  return context as MentionConversationContextSummary;
}

function assertMentionThread(
  response: HttpResponse,
  thread: Partial<MentionThreadContextSummary> | null | undefined,
  message: MessageSummary,
): MentionThreadContextSummary | null {
  if (message.rootMessageId === null) {
    if (thread !== null) {
      throw new Error(`Root Mention must not carry Thread context: ${response.bodyText}`);
    }
    return null;
  }
  if (
    thread === undefined ||
    thread === null ||
    typeof thread.rootMessageId !== "string" ||
    thread.rootMessageId !== message.rootMessageId ||
    typeof thread.rootExcerpt !== "string" ||
    typeof thread.rootDeleted !== "boolean" ||
    thread.rootAuthor === undefined ||
    typeof thread.rootAuthor.id !== "string" ||
    typeof thread.rootAuthor.handle !== "string" ||
    typeof thread.rootAuthor.displayName !== "string" ||
    typeof thread.rootAuthor.avatar?.initials !== "string" ||
    typeof thread.rootAuthor.avatar?.color !== "string"
  ) {
    throw new Error(`Reply Mention is missing Thread context: ${response.bodyText}`);
  }
  if (Object.keys(thread).sort().join(",") !== MENTION_THREAD_KEYS.join(",")) {
    throw new Error(`Mention Thread context has unexpected fields: ${response.bodyText}`);
  }
  return thread as MentionThreadContextSummary;
}

/**
 * Validates one Mentions-view item, failing loudly when the response shape or
 * email-free invariants are violated.
 */
export function assertMentionItem(
  response: HttpResponse,
  item: Partial<MentionItemSummary> | undefined,
): MentionItemSummary {
  if (
    item === undefined ||
    typeof item.messageId !== "string" ||
    item.messageId.length === 0 ||
    typeof item.mentionedAt !== "string" ||
    !Number.isFinite(Date.parse(item.mentionedAt)) ||
    typeof item.unread !== "boolean" ||
    item.conversation === undefined ||
    item.thread === undefined
  ) {
    throw new Error(`Response is missing a Mention item: ${response.bodyText}`);
  }
  if (Object.keys(item).sort().join(",") !== MENTION_ITEM_KEYS.join(",")) {
    throw new Error(`Mention item has unexpected fields: ${response.bodyText}`);
  }
  const message = assertMessageSummary(response, item.message);
  if (message.id !== item.messageId) {
    throw new Error(`Mention item messageId does not match its Message: ${response.bodyText}`);
  }
  if (message.deletedAt !== null) {
    throw new Error(`Mentions view exposed a Tombstone: ${response.bodyText}`);
  }
  const conversation = assertMentionContext(response, item.conversation);
  if (conversation.id !== message.conversationId) {
    throw new Error(`Mention Conversation context does not match its Message: ${response.bodyText}`);
  }
  const thread = assertMentionThread(response, item.thread, message);
  return { ...item, message, conversation, thread } as MentionItemSummary;
}

/**
 * Fetches one Mentions page through the real API and validates every item.
 * Fails loudly unless the server answers 200; negative cases call
 * `requestMentions` directly.
 */
export async function fetchMentions(
  client: HttpClient,
  options: MentionQueryOptions & { signal?: AbortSignal } = {},
): Promise<MentionListResult> {
  const response = await requestMentions(client, options);
  if (response.status !== 200) {
    throw new Error(
      `Mentions fetch failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{
    mentions?: Array<Partial<MentionItemSummary>>;
    nextCursor?: string | null;
  }>();
  if (
    !Array.isArray(body.mentions) ||
    (body.nextCursor !== null && typeof body.nextCursor !== "string")
  ) {
    throw new Error(`Mentions response is missing page metadata: ${response.bodyText}`);
  }
  return {
    response,
    mentions: body.mentions.map((item) => assertMentionItem(response, item)),
    nextCursor: body.nextCursor,
  };
}
