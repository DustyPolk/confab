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
import { validateSendMessageInput } from "../../shared/validation";
import { parseMessagePageQuery } from "../../shared/messages";
import type {
  MessageListResponse,
  SendMessageResponse,
} from "../../shared/api";

const ALLOWED_MESSAGE_METHODS = "GET, POST";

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
