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
import { validateSendDirectMessageInput } from "../../shared/validation";
import type { SendDirectMessageResponse } from "../../shared/api";
import { attachmentClaimErrorResponse } from "./attachments";

const ALLOWED_DIRECT_MESSAGE_METHODS = "POST";

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

function clientMessageIdConflictResponse(): Response {
  return errorResponse(
    409,
    "client_message_id_conflict",
    "This client message ID was already used for a different Message.",
  );
}

function memberNotFoundResponse(): Response {
  return errorResponse(404, "member_not_found", "Member not found.");
}

function memberNotActiveResponse(): Response {
  return errorResponse(409, "member_not_active", "Deactivated Members cannot be messaged.");
}

function selfDmResponse(): Response {
  return validationErrorResponse({
    recipientUserId: "You cannot start a direct message with yourself.",
  });
}

/**
 * POST /api/dm/:recipientUserId/messages
 *
 * Sends one root Message to the 1:1 DM with an active recipient, requiring an
 * active session and a same-origin `Origin`. If no DM exists for the pair, the
 * fixed two-participant DM Conversation and its sequence-1 first Message are
 * created atomically; otherwise the Message joins the existing DM through the
 * same Conversation rules as Channels. Body and idempotency-key validation are
 * identical to `POST /api/conversations/:conversationId/messages`: a new
 * Message (or a first Message that creates the DM) returns `201`; a matching
 * retry returns the original Message and Conversation with `200`; reusing the
 * key for a different target or content returns `409`. Self-DMs are rejected
 * with `422`, unknown recipients with `404 member_not_found`, and deactivated
 * recipients with `409 member_not_active`. Message bodies and client keys are
 * never logged or echoed in errors.
 */
export async function handleDirectMessageSend(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  recipientUserId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_DIRECT_MESSAGE_METHODS,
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

  const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSendDirectMessageInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.sendDirectMessage({
    actingUserId: authentication.auth.identity.user.id,
    recipientUserId,
    conversationId: generateId("cnv"),
    messageId: generateId("msg"),
    body: validation.values.body,
    attachmentIds: validation.values.attachmentIds,
    clientMessageId: validation.values.clientMessageId,
  });

  switch (result.status) {
    case "created": {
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
      return forbiddenResponse();
    case "self_dm":
      return selfDmResponse();
    case "recipient_not_found":
      return memberNotFoundResponse();
    case "recipient_not_active":
      return memberNotActiveResponse();
    case "not_found":
      return errorResponse(404, "not_found", "Not found");
  }

  throw new Error("Unhandled Direct Message send status.");
}
