import { rejectDisallowedOrigin } from "../auth/origin";
import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import {
  MAX_MESSAGE_JSON_BODY_BYTES,
  errorResponse,
  jsonResponse,
  readJsonObject,
  validationErrorResponse,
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

const ALLOWED_MESSAGE_METHODS = "GET, POST";
const ALLOWED_MESSAGE_ITEM_METHODS = "PATCH, DELETE";

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

function channelNotFoundResponse(): Response {
  return errorResponse(404, "channel_not_found", "Channel not found.");
}

function memberRequiredResponse(): Response {
  return errorResponse(
    403,
    "channel_member_required",
    "You must be a member of this Channel to do that.",
  );
}

function clientMessageIdConflictResponse(): Response {
  return errorResponse(
    409,
    "client_message_id_conflict",
    "This client message ID was already used for a different Message.",
  );
}

function messageNotFoundResponse(): Response {
  return errorResponse(404, "message_not_found", "Message not found.");
}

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
 * /api/conversations/:conversationId/messages
 *
 * GET lists main-timeline root Messages newest-first by sequence cursor for a
 * Conversation member (Channel member or DM participant): `?limit=` defaults
 * to 50 and is capped at 100;
 * `?before=<nextCursor>` pages older Messages. Inaccessible private and
 * unknown Conversations and DMs to non-participants return byte-identical
 * not-found responses; public non-members receive `403 channel_member_required`.
 * No Admin override exists.
 *
 * POST sends a root Message with `{ body, clientMessageId }` for a Conversation
 * member (Channel member or DM participant) and requires a same-origin `Origin`.
 * A new Message returns `201`; an
 * idempotent retry with the same author, key, target, and body returns the
 * original Message with `200`; reusing the key for a different target/content
 * returns `409 client_message_id_conflict`. Message bodies and client keys are
 * never logged or echoed in errors.
 */
export async function handleConversationMessages(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  conversationId: string,
): Promise<Response> {
  if (request.method === "GET") {
    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }

    const { searchParams } = new URL(request.url);
    const page = parseMessagePageQuery({
      before: searchParams.get("before"),
      limit: searchParams.get("limit"),
    });
    if (!page.ok) {
      return validationErrorResponse(page.fields);
    }

    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.listMessages({
      actingUserId: authentication.auth.identity.user.id,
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
        return forbiddenResponse();
      case "not_found":
        return channelNotFoundResponse();
      case "member_required":
        return memberRequiredResponse();
    }
  }

  if (request.method === "POST") {
    const originRejection = rejectDisallowedOrigin(request, env);
    if (originRejection !== null) {
      return originRejection;
    }

    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }

    const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateSendMessageInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.sendMessage({
      actingUserId: authentication.auth.identity.user.id,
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
        return forbiddenResponse();
      case "not_found":
        return channelNotFoundResponse();
      case "member_required":
        return memberRequiredResponse();
    }
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_MESSAGE_METHODS,
  });
}

/**
 * /api/messages/:messageId
 *
 * PATCH edits a Message's body as its author only. The JSON body is exactly
 * `{ "body" }`: non-empty text of at most 10,000 Unicode code points (the same
 * rule as a send while Attachments do not exist); every other field is rejected
 * explicitly. Edits overwrite the body, set `editedAt`, keep no revision
 * history, and preserve id, sequence, author, Conversation, Thread relation,
 * and `createdAt`. The acting author must still have Conversation access;
 * non-authors (including Admins) get `403 not_message_author`; Tombstones get
 * `409 message_deleted`; a missing Message is `404 message_not_found`; an
 * inaccessible private Channel or DM is the byte-identical
 * `404 channel_not_found`; a public Channel non-member gets
 * `403 channel_member_required`. A successful edit returns `200 { "message":
 * Message, "rootThread": ThreadSummary | null }` and fans out `message.updated`.
 *
 * DELETE Tombstones a Message in place. Authors may delete their own Messages
 * where they still have Conversation access; active Admins may delete any
 * Message in a public Channel (whether or not they joined it), but in private
 * Channels and DMs only the author may delete, even when the Admin is a member
 * or participant. A Tombstone is content-free (`body: ""`, `deletedAt` set),
 * preserves identity, sequence, and Thread Replies, rejects further edits,
 * deletes, and Replies (`409 message_deleted`), and returns `200 { "message":
 * Tombstone, "rootThread": ThreadSummary | null }` with `message.deleted` fanned
 * out. Message bodies are never logged or echoed in errors.
 */
export async function handleMessageItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  messageId: string,
): Promise<Response> {
  if (request.method !== "PATCH" && request.method !== "DELETE") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_MESSAGE_ITEM_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const actingUserId = authentication.auth.identity.user.id;

  if (request.method === "PATCH") {
    const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
    if (!body.ok) {
      return body.response;
    }
    const validation = validateEditMessageInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }
    const result = await workspace.editMessage({
      actingUserId,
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
        return forbiddenResponse();
      case "not_found":
        return channelNotFoundResponse();
      case "member_required":
        return memberRequiredResponse();
      case "message_not_found":
        return messageNotFoundResponse();
      case "not_author":
        return messageNotAuthorResponse("edit");
      case "message_deleted":
        return messageDeletedResponse("edit");
      case "body_required":
        return validationErrorResponse({ body: "Enter a message." });
    }
  }

  const result = await workspace.deleteMessage({ actingUserId, messageId });
  switch (result.status) {
    case "deleted": {
      const responseBody: MessageMutationResponse = {
        message: result.message,
        rootThread: result.rootThread,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "not_author":
      return messageNotAuthorResponse("delete");
    case "message_deleted":
      return messageDeletedResponse("delete");
  }
}
