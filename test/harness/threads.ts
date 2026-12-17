import type { Message, ThreadReadState, ThreadSummary } from "../../src/shared/api";
import { assertMessageSummary, assertThreadReadState, assertThreadSummary } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";
import { uniqueClientMessageId } from "./messages";

export interface ThreadResult {
  response: HttpResponse;
  root: Message;
  replies: Message[];
  nextCursor: string | null;
  replyCount: number;
  latestSequence: number;
  /** Viewer-specific Thread participation and unread reply state for the requester. */
  threadState: ThreadReadState;
}

export interface ReplySendResult {
  response: HttpResponse;
  message: Message;
  thread: ThreadSummary;
}

/** Builds the API path for one Thread: its root plus paginated Replies. */
export function threadPath(conversationId: string, rootMessageId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(rootMessageId)}`;
}

/** Builds the API path for sending a Reply to one Thread root. */
export function repliesPath(conversationId: string, rootMessageId: string): string {
  return `${threadPath(conversationId, rootMessageId)}/replies`;
}

export interface ThreadQueryOptions {
  before?: string | number | null;
  limit?: string | number | null;
}

/** Builds the query string for a Thread page (`?before=…&limit=…`). */
export function threadQuery(options: ThreadQueryOptions = {}): string {
  const params = new URLSearchParams();
  if (options.before !== undefined && options.before !== null) {
    params.set("before", String(options.before));
  }
  if (options.limit !== undefined && options.limit !== null) {
    params.set("limit", String(options.limit));
  }
  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}

/** Parses and validates a `{ message, thread }` Reply-send response body. */
export function parseReplyResponse(response: HttpResponse): {
  message: Message;
  thread: ThreadSummary;
} {
  const body = response.json<{ message?: unknown; thread?: unknown }>();
  return {
    message: assertMessageSummary(response, body.message),
    thread: assertThreadSummary(response, body.thread),
  };
}

/**
 * Fetches one Thread page (root plus newest-first Replies) and validates the
 * response shape. Fails loudly unless the server answers 200; negative cases
 * call `client.get` directly.
 */
export async function fetchThread(
  client: HttpClient,
  conversationId: string,
  rootMessageId: string,
  options: ThreadQueryOptions & { signal?: AbortSignal } = {},
): Promise<ThreadResult> {
  const response = await client.get(
    `${threadPath(conversationId, rootMessageId)}${threadQuery(options)}`,
    {
      signal: options.signal,
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `Thread fetch for ${rootMessageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{
    root?: unknown;
    replies?: unknown;
    nextCursor?: unknown;
    replyCount?: unknown;
    latestSequence?: unknown;
    threadState?: unknown;
  }>();
  if (
    !Array.isArray(body.replies) ||
    (body.nextCursor !== null && typeof body.nextCursor !== "string") ||
    typeof body.replyCount !== "number" ||
    typeof body.latestSequence !== "number"
  ) {
    throw new Error(`Thread response is missing page metadata: ${response.bodyText}`);
  }
  return {
    response,
    root: assertMessageSummary(response, body.root),
    replies: body.replies.map((reply) => assertMessageSummary(response, reply)),
    nextCursor: body.nextCursor,
    replyCount: body.replyCount,
    latestSequence: body.latestSequence,
    threadState: assertThreadReadState(response, body.threadState),
  };
}

export interface PostReplyOptions {
  body: string;
  clientMessageId?: string;
  /** Pending Attachment IDs to claim with this Reply, in display order. */
  attachmentIds?: string[];
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
  /** Extra body fields for negative tests (for example a body rootMessageId). */
  extraFields?: Record<string, unknown>;
}

/** Posts one Reply through the real API; returns the raw response for negative tests. */
export function postReply(
  client: HttpClient,
  conversationId: string,
  rootMessageId: string,
  options: PostReplyOptions,
): Promise<HttpResponse> {
  const { extraFields, ...rest } = options;
  return client.post(repliesPath(conversationId, rootMessageId), {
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
 * Sends one Reply as a fixture and returns the canonical Reply and updated root
 * Thread metadata. Fails loudly unless the server answers 201; replays and
 * conflict cases use `postReply` directly.
 */
export async function sendReply(
  client: HttpClient,
  conversationId: string,
  rootMessageId: string,
  options: PostReplyOptions,
): Promise<ReplySendResult> {
  const response = await postReply(client, conversationId, rootMessageId, options);
  if (response.status !== 201) {
    throw new Error(
      `Reply send to ${rootMessageId} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  return { response, ...parseReplyResponse(response) };
}
