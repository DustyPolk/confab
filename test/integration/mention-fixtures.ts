import {
  completeFirstRunSetup,
  joinViaInvite,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type {
  AuthSessionResponse,
  ConversationListResponse,
  ConversationSummary,
  Message,
  MessageAuthor,
  MessageListResponse,
} from "../../src/shared/api";

export interface MemberFixture {
  client: HttpClient;
  user: AuthSessionResponse["user"];
  author: MessageAuthor;
  email: string;
  handle: string;
  displayName: string;
  password: string;
}

export interface AdminFixture extends MemberFixture {
  session: AuthSessionResponse;
}

export function publicMember(user: AuthSessionResponse["user"]): MessageAuthor {
  return {
    id: user.id,
    handle: user.handle,
    displayName: user.displayName,
    avatar: user.avatar,
  };
}

/** Runs first-run setup and returns the Admin's signed-in client and session. */
export async function setupMentionAdmin(
  app: RunningApp,
  workspaceName: string,
  handle: string,
): Promise<AdminFixture> {
  const email = `${handle}@example.test`;
  const password = uniquePassword(handle);
  const setup = await completeFirstRunSetup(app, {
    workspaceName,
    email,
    handle,
    displayName: `${workspaceName} Admin`,
    password,
  });
  if (setup.response.status !== 201) {
    throw new Error(`Setup failed: ${setup.response.bodyText}`);
  }
  const session = setup.response.json<AuthSessionResponse>();
  return {
    client: setup.client,
    session,
    user: session.user,
    author: publicMember(session.user),
    email,
    handle,
    displayName: session.user.displayName,
    password,
  };
}

/** Invites a fresh active Member with a signed-in client. */
export async function inviteMentionMember(
  app: RunningApp,
  adminClient: HttpClient,
  label: string,
  overrides: { handle?: string; displayName?: string; email?: string } = {},
): Promise<MemberFixture> {
  const handle = overrides.handle ?? label;
  const email = overrides.email ?? `${handle}@example.test`;
  const displayName = overrides.displayName ?? `Member ${label}`;
  const password = uniquePassword(handle);
  const joined = await joinViaInvite(app, adminClient, {
    email,
    handle,
    displayName,
    password,
  });
  const session = joined.response.json<AuthSessionResponse>();
  return {
    client: joined.client,
    user: session.user,
    author: publicMember(session.user),
    email,
    handle,
    displayName,
    password,
  };
}

export async function addToChannel(
  client: HttpClient,
  channelId: string,
  userId: string,
): Promise<void> {
  const response = await client.post(`/api/channels/${encodeURIComponent(channelId)}/members`, {
    json: { userId },
  });
  if (response.status !== 200) {
    throw new Error(`Adding ${userId} to ${channelId} failed: ${response.bodyText}`);
  }
}

export async function removeFromChannel(
  client: HttpClient,
  channelId: string,
  userId: string,
): Promise<void> {
  const response = await client.delete(
    `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
  );
  if (response.status !== 200) {
    throw new Error(`Removing ${userId} from ${channelId} failed: ${response.bodyText}`);
  }
}

export async function joinChannel(client: HttpClient, channelId: string): Promise<void> {
  const response = await client.post(`/api/channels/${encodeURIComponent(channelId)}/join`);
  if (response.status !== 200) {
    throw new Error(`Joining ${channelId} failed: ${response.bodyText}`);
  }
}

export interface RootMessagesResult {
  response: Awaited<ReturnType<HttpClient["get"]>>;
  messages: Message[];
  latestSequence: number;
  nextCursor: string | null;
}

/** Lists a Conversation's main-timeline root Messages and parses the page. */
export async function listRootMessages(
  client: HttpClient,
  conversationId: string,
  query: { before?: string | number; limit?: string | number } = {},
): Promise<RootMessagesResult> {
  const params = new URLSearchParams();
  if (query.before !== undefined) {
    params.set("before", String(query.before));
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  const suffix = params.toString();
  const response = await client.get(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages${suffix.length > 0 ? `?${suffix}` : ""}`,
  );
  if (response.status !== 200) {
    throw new Error(`Listing Messages failed: ${response.bodyText}`);
  }
  const body = response.json<MessageListResponse>();
  return {
    response,
    messages: body.messages,
    latestSequence: body.latestSequence,
    nextCursor: body.nextCursor,
  };
}

export function rootByBody(messages: readonly Message[], body: string): Message {
  const found = messages.find((message) => message.body === body);
  if (found === undefined) {
    throw new Error(`Root Message not found by body: ${body}`);
  }
  return found;
}

/** Reads the acting Member's Conversation summary from GET /api/conversations. */
export async function conversationSummaryFor(
  client: HttpClient,
  conversationId: string,
): Promise<ConversationSummary> {
  const response = await client.get("/api/conversations");
  if (response.status !== 200) {
    throw new Error(`Conversation list failed: ${response.bodyText}`);
  }
  const entry = response
    .json<ConversationListResponse>()
    .conversations.find((candidate) => candidate.id === conversationId);
  if (entry === undefined) {
    throw new Error(`Conversation ${conversationId} is missing from the sidebar list.`);
  }
  return entry;
}
