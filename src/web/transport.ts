/**
 * Shared Web transport-and-realtime port seam.
 *
 * Keeps presentation-free Web state modules (User identity projection,
 * Sidebar sync, and Conversation/Thread sync) decoupled from browser
 * `WebSocket`, `fetch`, and `XMLHttpRequest` globals so production wires the
 * live HTTP+WebSocket adapter (`src/web/api.ts` + `RealtimeProvider`) while
 * Vitest runs deterministic tests against an in-memory adapter.
 */
import type {
  AddChannelMemberResponse,
  ChannelMemberListResponse,
  ConversationListResponse,
  ConversationReadResponse,
  MessageListResponse,
  MessageMutationResponse,
  PollChangeResponse,
  ReactionMutationResponse,
  RemoveChannelMemberResponse,
  SendDirectMessageResponse,
  SendMessageResponse,
  SendReplyResponse,
  ThreadReadResponse,
  ThreadResponse,
} from "../shared/api";
import type { NewPoll } from "../shared/polls";
import type { RealtimeEvent } from "../shared/realtime";

export type RealtimeConnectionStatus = "connecting" | "open" | "reconnecting";

/** Structured API error with machine-readable code and optional field messages. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string> | undefined;

  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** Whether a change was refused because its Channel is archived. */
export function isChannelArchived(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === "channel_archived";
}

/** Narrow realtime subscription seam consumed by Web state stores. */
export interface WebRealtimePort {
  /** Subscribes to parsed server-pushed realtime events; returns an unsubscribe callback. */
  subscribe(listener: (event: RealtimeEvent) => void): () => void;
  /**
   * Subscribes to successful WebSocket reconnect notifications (never fired for
   * the initial connection); returns an unsubscribe callback.
   */
  onReconnect(listener: () => void): () => void;
}

export interface SendMessageTransportInput {
  body: string;
  clientMessageId: string;
  attachmentIds?: string[];
  poll?: NewPoll;
}

export interface FetchPageTransportOptions {
  before?: string | null;
  signal?: AbortSignal;
}

export interface FetchMessagesTransportOptions extends FetchPageTransportOptions {
  after?: string | null;
  around?: string | null;
  limit?: number | null;
}

export interface MarkReadTransportInput {
  sequence?: number | null;
  /** The newest `readRevision` this tab knows. */
  seenRevision?: number | null;
}

/**
 * Shared Web transport-and-realtime port seam backing User identity
 * projection, Sidebar Conversation synchronization, the open Channel's member
 * list, and Conversation/Thread synchronization.
 */
export interface WebTransportPort {
  readonly realtime: WebRealtimePort;
  fetchConversations(signal?: AbortSignal): Promise<ConversationListResponse>;
  fetchChannelMembers(channelId: string, signal?: AbortSignal): Promise<ChannelMemberListResponse>;
  addChannelMember(channelId: string, userId: string): Promise<AddChannelMemberResponse>;
  removeChannelMember(channelId: string, userId: string): Promise<RemoveChannelMemberResponse>;
  fetchMessages(
    conversationId: string,
    options?: FetchMessagesTransportOptions,
  ): Promise<MessageListResponse>;
  markConversationRead(
    conversationId: string,
    input?: MarkReadTransportInput,
  ): Promise<ConversationReadResponse>;
  markConversationUnread(
    conversationId: string,
    messageId: string,
  ): Promise<ConversationReadResponse>;
  sendMessage(
    conversationId: string,
    input: SendMessageTransportInput,
  ): Promise<SendMessageResponse>;
  sendDirectMessage(
    recipientUserIds: readonly string[],
    input: SendMessageTransportInput,
  ): Promise<SendDirectMessageResponse>;
  fetchThread(
    conversationId: string,
    rootMessageId: string,
    options?: FetchPageTransportOptions,
  ): Promise<ThreadResponse>;
  markThreadRead(
    conversationId: string,
    rootMessageId: string,
    input?: MarkReadTransportInput,
  ): Promise<ThreadReadResponse>;
  markThreadUnread(
    conversationId: string,
    rootMessageId: string,
    messageId: string,
  ): Promise<ThreadReadResponse>;
  sendReply(
    conversationId: string,
    rootMessageId: string,
    input: SendMessageTransportInput,
  ): Promise<SendReplyResponse>;
  editMessage(messageId: string, body: string): Promise<MessageMutationResponse>;
  deleteMessage(messageId: string): Promise<MessageMutationResponse>;
  addReaction(messageId: string, emoji: string): Promise<ReactionMutationResponse>;
  removeReaction(messageId: string, emoji: string): Promise<ReactionMutationResponse>;
  voteInPoll(messageId: string, options: readonly number[]): Promise<PollChangeResponse>;
  closePoll(messageId: string): Promise<PollChangeResponse>;
}
