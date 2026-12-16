import { rejectDisallowedOrigin } from "../auth/origin";
import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import {
  MAX_JSON_BODY_BYTES,
  errorResponse,
  jsonResponse,
  readJsonObject,
  validationErrorResponse,
} from "../http";
import { validateAddReactionInput, validateReactionEmoji } from "../../shared/reactions";
import type { ReactionMutationResponse } from "../../shared/api";

const ALLOWED_COLLECTION_METHODS = "POST";
const ALLOWED_ITEM_METHODS = "DELETE";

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

function messageNotFoundResponse(): Response {
  return errorResponse(404, "message_not_found", "Message not found.");
}

/** A Tombstone is inert: both adding and removing Reactions are rejected. */
function messageDeletedResponse(): Response {
  return errorResponse(
    409,
    "message_deleted",
    "Deleted Messages cannot be reacted to.",
  );
}

/**
 * Maps the shared Reaction mutation outcomes onto the established HTTP error
 * contract. Inaccessible private Channels and DMs (including for Admins)
 * return the byte-identical `404 channel_not_found` response used by Message
 * reads, edits, and deletes; public Channel non-members get
 * `403 channel_member_required`; no Admin override exists.
 */
function mutationFailureResponse(
  status:
    | "forbidden"
    | "not_found"
    | "member_required"
    | "message_not_found"
    | "message_deleted",
): Response {
  switch (status) {
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "message_deleted":
      return messageDeletedResponse();
  }
}

/**
 * /api/messages/:messageId/reactions
 *
 * POST adds the acting Conversation member's Reaction for one Unicode emoji on
 * a non-Tombstone Message (root or Reply, Channel or DM). The JSON body is
 * exactly `{ "emoji": "…" }`; the emoji must satisfy the shared single-emoji
 * Unicode rule (multi-codepoint sequences allowed; custom emoji, images, text,
 * whitespace, control/invisible characters, multiple adjacent emoji, and
 * overlong sequences rejected with `422 validation_failed`), and every other
 * field is rejected explicitly. Adding an existing `(Message, Member, emoji)`
 * tuple is idempotent; multiple distinct emoji per Member are allowed. A
 * successful call returns `200 { "message": Message }` whose `reactions` field
 * is the updated summary (`count`, email-free `reactors`, viewer-specific
 * `reactedByMe`), with no event when the call was a no-op. A Tombstone gets
 * `409 message_deleted`; access outcomes match the Message endpoints
 * (inaccessible private Channel/DM `404 channel_not_found`, public
 * non-member `403 channel_member_required`, Admins have no override and no
 * ability to remove others' Reactions). A valid session and same-origin
 * `Origin` are required. Emoji values and Message data are never logged or
 * echoed in errors.
 */
export async function handleMessageReactions(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  messageId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_COLLECTION_METHODS,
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

  const body = await readJsonObject(request, MAX_JSON_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateAddReactionInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.addReaction({
    actingUserId: authentication.auth.identity.user.id,
    messageId,
    emoji: validation.values.emoji,
  });
  if (result.status !== "ok") {
    return mutationFailureResponse(result.status);
  }
  const responseBody: ReactionMutationResponse = { message: result.message };
  return jsonResponse(responseBody);
}

/**
 * /api/messages/:messageId/reactions/:emoji
 *
 * DELETE removes the acting Conversation member's own Reaction for the
 * URL-encoded Unicode emoji from a non-Tombstone Message. The emoji path segment
 * is decoded by the router and must satisfy the same Unicode emoji rule; an
 * invalid emoji is `422 validation_failed` with an `emoji` field error, and a
 * malformed or empty path segment is `404 not_found`. Removal deletes only the
 * acting Member's `(Message, Member, emoji)` tuple: other Members' Reactions
 * for the same emoji stay, no Admin removal exists, and removing an absent own
 * Reaction is an idempotent `200` no-op that emits no event. Responses are
 * `200 { "message": Message }` with the updated summary; a Tombstone gets
 * `409 message_deleted`, and access outcomes match the Message endpoints. A
 * valid session and same-origin `Origin` are required.
 */
export async function handleMessageReactionItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  messageId: string,
  emoji: string,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_ITEM_METHODS,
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

  const validation = validateReactionEmoji(emoji);
  if (!validation.ok) {
    return validationErrorResponse({ emoji: validation.message });
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.removeReaction({
    actingUserId: authentication.auth.identity.user.id,
    messageId,
    emoji: validation.value,
  });
  if (result.status !== "ok") {
    return mutationFailureResponse(result.status);
  }
  const responseBody: ReactionMutationResponse = { message: result.message };
  return jsonResponse(responseBody);
}
