import {
  MAX_MESSAGE_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  clientMessageIdConflictResponse,
  errorResponse,
  jsonResponse,
  memberNotFoundResponse,
  notFoundResponse,
  readJsonObject,
  validationErrorResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import { validateSendDirectMessageInput } from "../../shared/validation";
import type { SendDirectMessageResponse } from "../../shared/api";
import { attachmentClaimErrorResponse } from "./attachments";

function memberNotActiveResponse(): Response {
  return errorResponse(409, "member_not_active", "Deactivated Members cannot be messaged.");
}

function selfDmResponse(): Response {
  return validationErrorResponse({
    recipientUserId: "You cannot start a direct message with yourself.",
  });
}

/**
 * POST /api/dm/:recipientUserId/messages — sends one root Message to the 1:1
 * DM with an active recipient, creating the DM Conversation atomically on the
 * first Message.
 */
export function handleDirectMessageSend(
  request: Request,
  ctx: ExecutionContext,
  recipientUserId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateSendDirectMessageInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const result = await workspace.sendDirectMessage({
      actingUserId: auth.identity.user.id,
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
        return activeMembershipRequiredResponse();
      case "self_dm":
        return selfDmResponse();
      case "recipient_not_found":
        return memberNotFoundResponse();
      case "recipient_not_active":
        return memberNotActiveResponse();
      case "not_found":
        return notFoundResponse();
    }

    throw new Error("Unhandled Direct Message send status.");
  });
}
