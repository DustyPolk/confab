import {
  MAX_MESSAGE_JSON_BODY_BYTES,
  clientMessageIdConflictResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  messageAccessErrorResponse,
  readJsonObject,
  validationErrorResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import { attachmentClaimErrorResponse } from "./attachments";
import {
  validateEditMessageInput,
  validateSendMessageInput,
} from "../../shared/validation";
import { parseMessagePageQuery } from "../../shared/messages";
import type {
  MessageListResponse,
  MessageMutationResponse,
  SendMessageResponse,
} from "../../shared/api";

function messageNotAuthorResponse(action: "edit" | "delete"): Response {
  return errorResponse(
    403,
    "not_message_author",
    action === "edit"
      ? "Only the Message author can edit this Message."
      : "Only the Message author can delete this Message, except that Admins may moderate public Channels.",
  );
}

function messageDeletedResponse(action: "edit" | "delete"): Response {
  return errorResponse(
    409,
    "message_deleted",
    action === "edit"
      ? "Deleted Messages cannot be edited."
      : "This Message was already deleted.",
  );
}

/**
 * GET /api/conversations/:conversationId/messages — lists main-timeline root
 * Messages newest-first by sequence cursor for a Conversation member.
 */
export function handleConversationMessagesList(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const { searchParams } = new URL(request.url);
    const page = parseMessagePageQuery({
      before: searchParams.get("before"),
      limit: searchParams.get("limit"),
    });
    if (!page.ok) {
      return validationErrorResponse(page.fields);
    }

    const result = await workspace.listMessages({
      actingUserId: auth.identity.user.id,
      conversationId,
      beforeSequence: page.values.before,
      limit: page.values.limit,
    });
    switch (result.status) {
      case "ok": {
        const body: MessageListResponse = {
          messages: result.messages,
          nextCursor: result.nextCursor,
          latestSequence: result.latestSequence,
        };
        return jsonResponse(body);
      }
      case "forbidden":
      case "not_found":
      case "member_required":
        return conversationAccessErrorResponse(result.status);
    }
  });
}

/**
 * POST /api/conversations/:conversationId/messages — sends an idempotent root
 * Message for a Conversation member.
 */
export function handleConversationMessageSend(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateSendMessageInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const result = await workspace.sendMessage({
      actingUserId: auth.identity.user.id,
      conversationId,
      messageId: generateId("msg"),
      body: validation.values.body,
      attachmentIds: validation.values.attachmentIds,
      clientMessageId: validation.values.clientMessageId,
    });
    switch (result.status) {
      case "created": {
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
        return conversationAccessErrorResponse(result.status);
    }
  });
}

/**
 * PATCH /api/messages/:messageId — edits a Message's body as its author only.
 * Both nonexistent Message IDs and inaccessible private Channel / DM Messages
 * return byte-identical `404 message_not_found` responses.
 */
export function handleMessageEdit(
  request: Request,
  ctx: ExecutionContext,
  messageId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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
      messageId,
      body: validation.values.body,
    });
    switch (result.status) {
      case "edited": {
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
        return messageNotAuthorResponse("edit");
      case "message_deleted":
        return messageDeletedResponse("edit");
      case "body_required":
        return validationErrorResponse({ body: "Enter a message." });
    }
  });
}

/**
 * DELETE /api/messages/:messageId — Tombstones a Message in place (author, or
 * Admin in a public Channel only). Both nonexistent Message IDs and inaccessible
 * private Channel / DM Messages return byte-identical `404 message_not_found`.
 */
export function handleMessageDelete(
  request: Request,
  ctx: ExecutionContext,
  messageId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.deleteMessage({
      actingUserId: auth.identity.user.id,
      messageId,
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
    }
  });
}
