import {
  MAX_JSON_BODY_BYTES,
  errorResponse,
  jsonResponse,
  messageAccessErrorResponse,
  readJsonObject,
  validationErrorResponse,
  withAuth,
} from "../http";
import { validateAddReactionInput, validateReactionEmoji } from "../../shared/reactions";
import type { ReactionMutationResponse } from "../../shared/api";

/** A Tombstone is inert: both adding and removing Reactions are rejected. */
function messageDeletedResponse(): Response {
  return errorResponse(
    409,
    "message_deleted",
    "Deleted Messages cannot be reacted to.",
  );
}

function mutationFailureResponse(
  status:
    | "forbidden"
    | "not_found"
    | "member_required"
    | "message_not_found"
    | "message_deleted",
): Response {
  if (status === "message_deleted") {
    return messageDeletedResponse();
  }
  return messageAccessErrorResponse(status);
}

/**
 * POST /api/messages/:messageId/reactions — adds the acting Conversation
 * member's Reaction for one Unicode emoji on a non-Tombstone Message.
 */
export function handleMessageReactionAdd(
  request: Request,
  ctx: ExecutionContext,
  messageId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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
      messageId,
      emoji: validation.values.emoji,
    });
    if (result.status !== "ok") {
      return mutationFailureResponse(result.status);
    }
    const responseBody: ReactionMutationResponse = { message: result.message };
    return jsonResponse(responseBody);
  });
}

/**
 * DELETE /api/messages/:messageId/reactions/:emoji — removes the acting
 * Conversation member's own Reaction for the decoded Unicode emoji.
 */
export function handleMessageReactionRemove(
  request: Request,
  ctx: ExecutionContext,
  messageId: string,
  emoji: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const validation = validateReactionEmoji(emoji);
    if (!validation.ok) {
      return validationErrorResponse({ emoji: validation.message });
    }

    const result = await workspace.removeReaction({
      actingUserId: auth.identity.user.id,
      messageId,
      emoji: validation.value,
    });
    if (result.status !== "ok") {
      return mutationFailureResponse(result.status);
    }
    const responseBody: ReactionMutationResponse = { message: result.message };
    return jsonResponse(responseBody);
  });
}
