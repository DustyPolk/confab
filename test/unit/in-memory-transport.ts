import type {
  AddChannelMemberResponse,
  ChannelMemberListResponse,
  ConversationListResponse,
  ConversationReadResponse,
  MessageListResponse,
  MessageMutationResponse,
  ReactionMutationResponse,
  RemoveChannelMemberResponse,
  SendDirectMessageResponse,
  SendMessageResponse,
  SendReplyResponse,
  ThreadReadResponse,
  ThreadResponse,
} from "../../src/shared/api";
import type {
  FetchMessagesTransportOptions,
  FetchPageTransportOptions,
  MarkReadTransportInput,
  SendMessageTransportInput,
  WebTransportPort,
} from "../../src/web/transport";
import {
  createInMemoryRealtimePort,
  type InMemoryRealtimePort,
} from "./in-memory-realtime";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** Controllable Promise for deterministically testing in-flight HTTP/realtime races. */
export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Flushes pending microtasks so resolved async transport promises settle. */
export async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

export interface InMemoryTransportHandlers {
  fetchConversations?: (signal?: AbortSignal) => Promise<ConversationListResponse>;
  fetchChannelMembers?: (
    channelId: string,
    signal?: AbortSignal,
  ) => Promise<ChannelMemberListResponse>;
  addChannelMember?: (channelId: string, userId: string) => Promise<AddChannelMemberResponse>;
  removeChannelMember?: (
    channelId: string,
    userId: string,
  ) => Promise<RemoveChannelMemberResponse>;
  fetchMessages?: (
    conversationId: string,
    options?: FetchMessagesTransportOptions,
  ) => Promise<MessageListResponse>;
  markConversationRead?: (
    conversationId: string,
    input?: MarkReadTransportInput,
  ) => Promise<ConversationReadResponse>;
  markConversationUnread?: (
    conversationId: string,
    messageId: string,
  ) => Promise<ConversationReadResponse>;
  sendMessage?: (
    conversationId: string,
    input: SendMessageTransportInput,
  ) => Promise<SendMessageResponse>;
  sendDirectMessage?: (
    recipientUserIds: readonly string[],
    input: SendMessageTransportInput,
  ) => Promise<SendDirectMessageResponse>;
  fetchThread?: (
    conversationId: string,
    rootMessageId: string,
    options?: FetchPageTransportOptions,
  ) => Promise<ThreadResponse>;
  markThreadRead?: (
    conversationId: string,
    rootMessageId: string,
    input?: MarkReadTransportInput,
  ) => Promise<ThreadReadResponse>;
  markThreadUnread?: (
    conversationId: string,
    rootMessageId: string,
    messageId: string,
  ) => Promise<ThreadReadResponse>;
  sendReply?: (
    conversationId: string,
    rootMessageId: string,
    input: SendMessageTransportInput,
  ) => Promise<SendReplyResponse>;
  editMessage?: (messageId: string, body: string) => Promise<MessageMutationResponse>;
  deleteMessage?: (messageId: string) => Promise<MessageMutationResponse>;
  addReaction?: (messageId: string, emoji: string) => Promise<ReactionMutationResponse>;
  removeReaction?: (messageId: string, emoji: string) => Promise<ReactionMutationResponse>;
}

export interface InMemoryTransportCalls {
  readonly fetchConversations: Array<{ signal?: AbortSignal }>;
  readonly fetchChannelMembers: Array<{ channelId: string; signal?: AbortSignal }>;
  readonly addChannelMember: Array<{ channelId: string; userId: string }>;
  readonly removeChannelMember: Array<{ channelId: string; userId: string }>;
  readonly fetchMessages: Array<{
    conversationId: string;
    options?: FetchMessagesTransportOptions;
  }>;
  readonly markConversationRead: Array<{
    conversationId: string;
    input?: MarkReadTransportInput;
  }>;
  readonly sendMessage: Array<{
    conversationId: string;
    input: SendMessageTransportInput;
  }>;
  readonly sendDirectMessage: Array<{
    recipientUserIds: readonly string[];
    input: SendMessageTransportInput;
  }>;
  readonly fetchThread: Array<{
    conversationId: string;
    rootMessageId: string;
    options?: FetchPageTransportOptions;
  }>;
  readonly markThreadRead: Array<{
    conversationId: string;
    rootMessageId: string;
    input?: MarkReadTransportInput;
  }>;
  readonly sendReply: Array<{
    conversationId: string;
    rootMessageId: string;
    input: SendMessageTransportInput;
  }>;
  readonly editMessage: Array<{ messageId: string; body: string }>;
  readonly deleteMessage: Array<{ messageId: string }>;
  readonly addReaction: Array<{ messageId: string; emoji: string }>;
  readonly removeReaction: Array<{ messageId: string; emoji: string }>;
}

export interface InMemoryWebTransport extends WebTransportPort {
  readonly realtime: InMemoryRealtimePort;
  readonly calls: InMemoryTransportCalls;
  readonly handlers: InMemoryTransportHandlers;
}

function unconfigured(name: string): never {
  throw new Error(`InMemoryWebTransport handler not configured for ${name}`);
}

/**
 * Deterministic in-memory adapter for `WebTransportPort`, shared by Vitest
 * unit tests across User identity, Sidebar sync, and Conversation/Thread sync.
 */
export function createInMemoryWebTransport(
  initialHandlers: InMemoryTransportHandlers = {},
): InMemoryWebTransport {
  const realtime = createInMemoryRealtimePort();
  const handlers: InMemoryTransportHandlers = { ...initialHandlers };
  const calls: InMemoryTransportCalls = {
    fetchConversations: [],
    fetchChannelMembers: [],
    addChannelMember: [],
    removeChannelMember: [],
    fetchMessages: [],
    markConversationRead: [],
    sendMessage: [],
    sendDirectMessage: [],
    fetchThread: [],
    markThreadRead: [],
    sendReply: [],
    editMessage: [],
    deleteMessage: [],
    addReaction: [],
    removeReaction: [],
  };

  return {
    realtime,
    calls,
    handlers,
    fetchConversations(signal) {
      calls.fetchConversations.push({ signal });
      return handlers.fetchConversations !== undefined
        ? handlers.fetchConversations(signal)
        : unconfigured("fetchConversations");
    },
    fetchChannelMembers(channelId, signal) {
      calls.fetchChannelMembers.push({ channelId, signal });
      return handlers.fetchChannelMembers !== undefined
        ? handlers.fetchChannelMembers(channelId, signal)
        : unconfigured("fetchChannelMembers");
    },
    addChannelMember(channelId, userId) {
      calls.addChannelMember.push({ channelId, userId });
      return handlers.addChannelMember !== undefined
        ? handlers.addChannelMember(channelId, userId)
        : unconfigured("addChannelMember");
    },
    removeChannelMember(channelId, userId) {
      calls.removeChannelMember.push({ channelId, userId });
      return handlers.removeChannelMember !== undefined
        ? handlers.removeChannelMember(channelId, userId)
        : unconfigured("removeChannelMember");
    },
    fetchMessages(conversationId, options) {
      calls.fetchMessages.push({ conversationId, options });
      return handlers.fetchMessages !== undefined
        ? handlers.fetchMessages(conversationId, options)
        : unconfigured("fetchMessages");
    },
    markConversationRead(conversationId, input) {
      calls.markConversationRead.push({ conversationId, input });
      return handlers.markConversationRead !== undefined
        ? handlers.markConversationRead(conversationId, input)
        : unconfigured("markConversationRead");
    },
    markConversationUnread(conversationId, messageId) {
      return (
        handlers.markConversationUnread?.(conversationId, messageId) ??
        unconfigured("markConversationUnread")
      );
    },
    sendMessage(conversationId, input) {
      calls.sendMessage.push({ conversationId, input });
      return handlers.sendMessage !== undefined
        ? handlers.sendMessage(conversationId, input)
        : unconfigured("sendMessage");
    },
    sendDirectMessage(recipientUserIds, input) {
      calls.sendDirectMessage.push({ recipientUserIds, input });
      return handlers.sendDirectMessage !== undefined
        ? handlers.sendDirectMessage(recipientUserIds, input)
        : unconfigured("sendDirectMessage");
    },
    fetchThread(conversationId, rootMessageId, options) {
      calls.fetchThread.push({ conversationId, rootMessageId, options });
      return handlers.fetchThread !== undefined
        ? handlers.fetchThread(conversationId, rootMessageId, options)
        : unconfigured("fetchThread");
    },
    markThreadRead(conversationId, rootMessageId, input) {
      calls.markThreadRead.push({ conversationId, rootMessageId, input });
      return handlers.markThreadRead !== undefined
        ? handlers.markThreadRead(conversationId, rootMessageId, input)
        : unconfigured("markThreadRead");
    },
    markThreadUnread(conversationId, rootMessageId, messageId) {
      return (
        handlers.markThreadUnread?.(conversationId, rootMessageId, messageId) ??
        unconfigured("markThreadUnread")
      );
    },
    sendReply(conversationId, rootMessageId, input) {
      calls.sendReply.push({ conversationId, rootMessageId, input });
      return handlers.sendReply !== undefined
        ? handlers.sendReply(conversationId, rootMessageId, input)
        : unconfigured("sendReply");
    },
    editMessage(messageId, body) {
      calls.editMessage.push({ messageId, body });
      return handlers.editMessage !== undefined
        ? handlers.editMessage(messageId, body)
        : unconfigured("editMessage");
    },
    deleteMessage(messageId) {
      calls.deleteMessage.push({ messageId });
      return handlers.deleteMessage !== undefined
        ? handlers.deleteMessage(messageId)
        : unconfigured("deleteMessage");
    },
    addReaction(messageId, emoji) {
      calls.addReaction.push({ messageId, emoji });
      return handlers.addReaction !== undefined
        ? handlers.addReaction(messageId, emoji)
        : unconfigured("addReaction");
    },
    removeReaction(messageId, emoji) {
      calls.removeReaction.push({ messageId, emoji });
      return handlers.removeReaction !== undefined
        ? handlers.removeReaction(messageId, emoji)
        : unconfigured("removeReaction");
    },
    voteInPoll: () => unconfigured("voteInPoll"),
    closePoll: () => unconfigured("closePoll"),
  };
}
