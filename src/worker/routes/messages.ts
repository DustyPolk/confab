/**
 * Messages, DM creation/send, Threads/Replies, and Reactions routes.
 */
import type {
  MessageListResponse,
  MessageMutationResponse,
  ReactionMutationResponse,
  SendDirectMessageResponse,
  SendMessageResponse,
  SendReplyResponse,
  ThreadResponse,
} from "../../shared/api";
import { parseConversationMessagePageQuery, parseMessagePageQuery } from "../../shared/messages";
import {
  MAX_DISTINCT_REACTIONS_PER_MESSAGE,
  validateAddReactionInput,
  validateReactionEmoji,
} from "../../shared/reactions";
import {
  validateEditMessageInput,
  validateSendDirectMessageInput,
  validateSendGroupMessageInput,
  validateSendMessageInput,
  validateSendReplyInput,
  type SendMessageFormValues,
} from "../../shared/validation";
import {
  MAX_JSON_BODY_BYTES,
  MAX_MESSAGE_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  clientMessageIdConflictResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  memberNotFoundResponse,
  messageAccessErrorResponse,
  notFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  threadNotFoundResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { previewLinkOf } from "../link-preview";
import { pushNewMessage } from "../push";
import { generateId } from "../security/tokens";
import { attachmentClaimErrorResponse } from "./attachments";

export function messageNotAuthorResponse(action: "edit" | "delete"): Response {
  return errorResponse(
    403,
    "not_message_author",
    action === "edit"
      ? "Only the Message author can edit this Message."
      : "Only the Message author can delete this Message, except that Admins may moderate public Channels.",
  );
}

export function messageDeletedResponse(action: "edit" | "delete" | "reply" | "reaction"): Response {
  switch (action) {
    case "edit":
      return errorResponse(409, "message_deleted", "Deleted Messages cannot be edited.");
    case "delete":
      return errorResponse(409, "message_deleted", "This Message was already deleted.");
    case "reply":
      return errorResponse(
        409,
        "message_deleted",
        "This Message was deleted and cannot receive Replies.",
      );
    case "reaction":
      return errorResponse(409, "message_deleted", "Deleted Messages cannot be reacted to.");
  }
}

function reactionLimitReachedResponse(): Response {
  return errorResponse(
    422,
    "reaction_limit_reached",
    `A Message can have at most ${MAX_DISTINCT_REACTIONS_PER_MESSAGE} distinct Reactions.`,
  );
}

export function reactionFailureResponse(
  result:
    | {
        status:
          | "forbidden"
          | "not_found"
          | "member_required"
          | "archived"
          | "message_not_found"
          | "message_deleted"
          | "reaction_limit_reached"
          | "unknown_emoji";
      }
    | { status: "rate_limited"; retryAfterSeconds: number },
): Response {
  switch (result.status) {
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Reaction attempts. Try again later.",
      );
    case "unknown_emoji":
      return validationErrorResponse({ emoji: "No Custom emoji has this name." });
    case "reaction_limit_reached":
      return reactionLimitReachedResponse();
    case "message_deleted":
      return messageDeletedResponse("reaction");
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
    case "message_not_found":
      return messageAccessErrorResponse(result.status);
  }
}

export function dmParticipantNotActiveResponse(): Response {
  return errorResponse(409, "member_not_active", "Deactivated Members cannot be messaged.");
}

function selfDmResponse(): Response {
  return validationErrorResponse({
    recipientUserId: "You cannot start a direct message with yourself.",
  });
}

/**
 * GET /api/conversations/:conversationId/messages — lists main-timeline root
 * Messages newest-first by sequence cursor (`before`, `after`, or `around`)
 * for a Conversation member.
 */
export async function handleConversationMessagesList({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const page = parseConversationMessagePageQuery({
    before: searchParams.get("before"),
    after: searchParams.get("after"),
    around: searchParams.get("around"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }

  const result = await workspace.listMessages({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    cursor: page.values.cursor,
    limit: page.values.limit,
  });
  switch (result.status) {
    case "ok": {
      const body: MessageListResponse = {
        messages: result.messages,
        nextCursor: result.nextCursor,
        hasOlder: result.hasOlder,
        hasNewer: result.hasNewer,
        nextBeforeCursor: result.nextBeforeCursor,
        nextAfterCursor: result.nextAfterCursor,
        latestSequence: result.latestSequence,
      };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
  }
}

/**
 * POST /api/conversations/:conversationId/messages — sends an idempotent root
 * Message for a Conversation member.
 */
export async function handleConversationMessageSend({
  request,
  env,
  ctx,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSendMessageInput(body.value, { takesPoll: true });
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.sendMessage({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    messageId: generateId("msg"),
    body: validation.values.body,
    attachmentIds: validation.values.attachmentIds,
    clientMessageId: validation.values.clientMessageId,
    poll: validation.values.poll,
  });
  switch (result.status) {
    case "created": {
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      previewLinkOf({ env, ctx, workspace }, result.message);
      const responseBody: SendMessageResponse = { message: result.message };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "replayed": {
      const responseBody: SendMessageResponse = { message: result.message };
      return jsonResponse(responseBody);
    }
    case "invalid_attachments":
      return attachmentClaimErrorResponse(result.reason);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "dm_participant_not_active":
      return dmParticipantNotActiveResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Messages sent. Try again later.",
      );
  }
}

/**
 * POST /api/dm/:recipientUserId/messages — sends one root Message to the 1:1
 * DM with an active recipient, creating the DM Conversation atomically on the
 * first Message.
 */
export async function handleDirectMessageSend(
  context: ApiAuthContext<{ readonly recipientUserId: string }>,
): Promise<Response> {
  const { request, params } = context;
  const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSendDirectMessageInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  return sendDirectMessage(context, [params.recipientUserId], validation.values);
}

/**
 * POST /api/group-dms/messages — sends one root Message to the group DM of the
 * acting Member and 2 to 8 active recipients, creating it atomically on the
 * first Message.
 */
export async function handleGroupDirectMessageSend(context: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(context.request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateSendGroupMessageInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const { recipientUserIds, ...message } = validation.values;
  if (recipientUserIds.includes(context.auth.identity.user.id)) {
    return validationErrorResponse({
      recipientUserIds: "Leave yourself out. You are always in the group.",
    });
  }
  return sendDirectMessage(context, recipientUserIds, message);
}

async function sendDirectMessage(
  { env, ctx, auth, workspace }: Pick<ApiAuthContext, "env" | "ctx" | "auth" | "workspace">,
  recipientUserIds: readonly string[],
  message: SendMessageFormValues,
): Promise<Response> {
  const result = await workspace.sendDirectMessage({
    actingUserId: auth.identity.user.id,
    recipientUserIds,
    conversationId: generateId("cnv"),
    messageId: generateId("msg"),
    body: message.body,
    attachmentIds: message.attachmentIds,
    clientMessageId: message.clientMessageId,
  });

  switch (result.status) {
    case "created": {
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      previewLinkOf({ env, ctx, workspace }, result.message);
      const responseBody: SendDirectMessageResponse = {
        conversation: result.conversation,
        message: result.message,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "replayed": {
      const responseBody: SendDirectMessageResponse = {
        conversation: result.conversation,
        message: result.message,
      };
      return jsonResponse(responseBody);
    }
    case "invalid_attachments":
      return attachmentClaimErrorResponse(result.reason);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "self_dm":
      return selfDmResponse();
    case "recipient_not_found":
      return memberNotFoundResponse();
    case "recipient_not_active":
      return dmParticipantNotActiveResponse();
    case "not_found":
      return notFoundResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Messages sent. Try again later.",
      );
  }

  throw new Error("Unhandled DM send status.");
}

/**
 * PATCH /api/messages/:messageId — edits a Message's body as its author only.
 * Both nonexistent Message IDs and inaccessible private Channel / DM Messages
 * return byte-identical `404 message_not_found` responses.
 */
export async function handleMessageEdit({
  request,
  env,
  ctx,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateEditMessageInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.editMessage({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
    body: validation.values.body,
  });
  switch (result.status) {
    case "edited": {
      previewLinkOf({ env, ctx, workspace }, result.message);
      const responseBody: MessageMutationResponse = {
        message: result.message,
        rootThread: result.rootThread,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
    case "message_not_found":
      return messageAccessErrorResponse(result.status);
    case "not_author":
      return messageNotAuthorResponse("edit");
    case "message_deleted":
      return messageDeletedResponse("edit");
    case "is_poll":
      return errorResponse(409, "poll_not_editable", "A Poll can’t be edited.");
    case "body_required":
      return validationErrorResponse({ body: "Enter a message." });
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Message edit attempts. Try again later.",
      );
  }
}

/**
 * DELETE /api/messages/:messageId — Tombstones a Message in place (author, or
 * Admin in a public Channel only). Both nonexistent Message IDs and inaccessible
 * private Channel / DM Messages return byte-identical `404 message_not_found`.
 */
export async function handleMessageDelete({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const result = await workspace.deleteMessage({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
  });
  switch (result.status) {
    case "deleted": {
      const responseBody: MessageMutationResponse = {
        message: result.message,
        rootThread: result.rootThread,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
    case "message_not_found":
      return messageAccessErrorResponse(result.status);
    case "not_author":
      return messageNotAuthorResponse("delete");
    case "message_deleted":
      return messageDeletedResponse("delete");
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Message deletions. Try again shortly.",
      );
  }
}

/**
 * GET /api/conversations/:conversationId/threads/:rootMessageId — returns the
 * root Message, Thread metadata, viewer Thread state, and one page of Replies.
 */
export async function handleConversationThreadGet({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{
  readonly conversationId: string;
  readonly rootMessageId: string;
}>): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const page = parseMessagePageQuery({
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }

  const result = await workspace.getThread({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    rootMessageId: params.rootMessageId,
    beforeSequence: page.values.before,
    limit: page.values.limit,
  });
  switch (result.status) {
    case "ok": {
      const body: ThreadResponse = {
        root: result.root,
        replies: result.replies,
        nextCursor: result.nextCursor,
        replyCount: result.replyCount,
        latestSequence: result.latestSequence,
        threadState: result.threadState,
      };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "thread_not_found":
      return threadNotFoundResponse();
  }
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/replies —
 * sends one idempotent Reply in a Thread for a Conversation member.
 */
export async function handleConversationThreadReplySend({
  request,
  env,
  ctx,
  auth,
  workspace,
  params,
}: ApiAuthContext<{
  readonly conversationId: string;
  readonly rootMessageId: string;
}>): Promise<Response> {
  const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSendReplyInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.sendReply({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    rootMessageId: params.rootMessageId,
    messageId: generateId("msg"),
    body: validation.values.body,
    attachmentIds: validation.values.attachmentIds,
    clientMessageId: validation.values.clientMessageId,
  });
  switch (result.status) {
    case "created": {
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      previewLinkOf({ env, ctx, workspace }, result.message);
      const responseBody: SendReplyResponse = {
        message: result.message,
        thread: result.thread,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "replayed": {
      const responseBody: SendReplyResponse = {
        message: result.message,
        thread: result.thread,
      };
      return jsonResponse(responseBody);
    }
    case "invalid_attachments":
      return attachmentClaimErrorResponse(result.reason);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "dm_participant_not_active":
      return dmParticipantNotActiveResponse();
    case "thread_not_found":
      return threadNotFoundResponse();
    case "message_deleted":
      return messageDeletedResponse("reply");
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Messages sent. Try again later.",
      );
  }
}

/**
 * POST /api/messages/:messageId/reactions — adds the acting Conversation
 * member's Reaction for one Unicode emoji on a non-Tombstone Message.
 */
export async function handleMessageReactionAdd({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const body = await readJsonObject(request, MAX_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateAddReactionInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.addReaction({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
    emoji: validation.values.emoji,
  });
  if (result.status !== "ok") {
    return reactionFailureResponse(result);
  }
  const responseBody: ReactionMutationResponse = { message: result.message };
  return jsonResponse(responseBody);
}

/**
 * DELETE /api/messages/:messageId/reactions/:emoji — removes the acting
 * Conversation member's own Reaction for the decoded emoji.
 */
export async function handleMessageReactionRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string; readonly emoji: string }>): Promise<Response> {
  const validation = validateReactionEmoji(params.emoji);
  if (!validation.ok) {
    return validationErrorResponse({ emoji: validation.message });
  }

  const result = await workspace.removeReaction({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
    emoji: validation.value,
  });
  if (result.status !== "ok") {
    return reactionFailureResponse(result);
  }
  const responseBody: ReactionMutationResponse = { message: result.message };
  return jsonResponse(responseBody);
}
