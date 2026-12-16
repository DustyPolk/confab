import type { HttpClient, HttpResponse } from "./http";

/** Email-free Conversation read state returned by read endpoints. */
export interface ConversationReadStateShape {
  conversationId: string;
  readSequence: number;
  latestSequence: number;
  unreadCount: number;
  unreadMentionCount: number;
}

/** Email-free Thread read state returned by Thread reads and read endpoints. */
export interface ThreadReadStateShape {
  conversationId: string;
  rootMessageId: string;
  participant: boolean;
  readSequence: number | null;
  latestSequence: number;
  unreadReplyCount: number;
  unreadMentionCount: number;
}

export interface ConversationReadResult {
  response: HttpResponse;
  readState: ConversationReadStateShape;
}

export interface ThreadReadResult {
  response: HttpResponse;
  threadState: ThreadReadStateShape;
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

function assertNonNegativeInteger(value: unknown, label: string, response: HttpResponse): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Response is missing a valid ${label}: ${response.bodyText}`);
  }
  return value;
}

export function assertConversationReadState(
  response: HttpResponse,
  state: Partial<ConversationReadStateShape> | undefined,
): ConversationReadStateShape {
  if (
    state === undefined ||
    typeof state.conversationId !== "string" ||
    state.conversationId.length === 0
  ) {
    throw new Error(`Response is missing Conversation read state: ${response.bodyText}`);
  }
  const readSequence = assertNonNegativeInteger(state.readSequence, "readSequence", response);
  const latestSequence = assertNonNegativeInteger(state.latestSequence, "latestSequence", response);
  if (readSequence > latestSequence) {
    throw new Error(`Read state readSequence exceeds latestSequence: ${response.bodyText}`);
  }
  const unreadCount = assertNonNegativeInteger(state.unreadCount, "unreadCount", response);
  const unreadMentionCount = assertNonNegativeInteger(
    state.unreadMentionCount,
    "unreadMentionCount",
    response,
  );
  return {
    conversationId: state.conversationId,
    readSequence,
    latestSequence,
    unreadCount,
    unreadMentionCount,
  };
}

export function assertThreadReadState(
  response: HttpResponse,
  state: Partial<ThreadReadStateShape> | undefined,
): ThreadReadStateShape {
  if (
    state === undefined ||
    typeof state.conversationId !== "string" ||
    typeof state.rootMessageId !== "string" ||
    state.rootMessageId.length === 0 ||
    typeof state.participant !== "boolean"
  ) {
    throw new Error(`Response is missing Thread read state: ${response.bodyText}`);
  }
  const latestSequence = assertNonNegativeInteger(state.latestSequence, "latestSequence", response);
  const unreadReplyCount = assertNonNegativeInteger(
    state.unreadReplyCount,
    "unreadReplyCount",
    response,
  );
  const unreadMentionCount = assertNonNegativeInteger(
    state.unreadMentionCount,
    "unreadMentionCount",
    response,
  );
  if (!state.participant) {
    if (state.readSequence !== null || unreadReplyCount !== 0) {
      throw new Error(`Non-participant Thread state must be empty: ${response.bodyText}`);
    }
    return {
      conversationId: state.conversationId,
      rootMessageId: state.rootMessageId,
      participant: false,
      readSequence: null,
      latestSequence,
      unreadReplyCount: 0,
      unreadMentionCount,
    };
  }
  const readSequence = assertNonNegativeInteger(state.readSequence, "readSequence", response);
  if (readSequence > latestSequence) {
    throw new Error(`Thread readSequence exceeds latestSequence: ${response.bodyText}`);
  }
  return {
    conversationId: state.conversationId,
    rootMessageId: state.rootMessageId,
    participant: true,
    readSequence,
    latestSequence,
    unreadReplyCount,
    unreadMentionCount,
  };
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
  const body = response.json<{ readState?: Partial<ConversationReadStateShape> }>();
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
  const body = response.json<{ threadState?: Partial<ThreadReadStateShape> }>();
  return {
    response,
    threadState: assertThreadReadState(response, body.threadState),
  };
}
