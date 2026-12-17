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
import { validateSendReplyInput } from "../../shared/validation";
import { parseMessagePageQuery } from "../../shared/messages";
import type { SendReplyResponse, ThreadResponse } from "../../shared/api";
import { attachmentClaimErrorResponse } from "./attachments";

const ALLOWED_THREAD_METHODS = "GET";
const ALLOWED_REPLY_METHODS = "POST";

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

function conversationNotFoundResponse(): Response {
  return errorResponse(404, "channel_not_found", "Channel not found.");
}

function memberRequiredResponse(): Response {
  return errorResponse(
    403,
    "channel_member_required",
    "You must be a member of this Channel to do that.",
  );
}

/**
 * The root ID is unknown, is a Reply rather than a root, or belongs to another
 * Conversation. All three are indistinguishable so Thread reads and Reply sends
 * never reveal Messages outside the Conversation they address.
 */
function threadNotFoundResponse(): Response {
  return errorResponse(404, "thread_not_found", "Thread not found.");
}

function clientMessageIdConflictResponse(): Response {
  return errorResponse(
    409,
    "client_message_id_conflict",
    "This client message ID was already used for a different Message.",
  );
}

/** A Tombstoned root keeps its Thread readable but accepts no new Replies. */
function messageDeletedResponse(): Response {
  return errorResponse(
    409,
    "message_deleted",
    "This Message was deleted and cannot receive Replies.",
  );
}

/**
 * GET /api/conversations/:conversationId/threads/:rootMessageId
 *
 * Returns the root Message with its derived Thread metadata, viewer-specific
 * `threadParticipant`/`unreadReplyCount`, and one page of its Replies
 * newest-first by Conversation sequence for a Conversation member, plus the
 * requesting Member's `threadState` (participation, read position, Thread
 * frontier, and derived unread Reply/mention counts).
 * `?limit=` defaults to 50 and is capped at 100; `?before=<nextCursor>` pages
 * older Replies. Conversation access follows the established Message rules:
 * public Channel non-members get `403 channel_member_required`; unknown
 * Conversations, private Channels to non-members, and DMs to non-participants
 * (including Admins) return the byte-identical `404 channel_not_found` response.
 * An unknown root, a Reply ID, and a root from another Conversation all return
 * `404 thread_not_found`. Replies are never included in the main timeline.
 */
export async function handleConversationThread(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_THREAD_METHODS,
    });
  }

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
  const result = await workspace.getThread({
    actingUserId: authentication.auth.identity.user.id,
    conversationId,
    rootMessageId,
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
      return forbiddenResponse();
    case "not_found":
      return conversationNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
    case "thread_not_found":
      return threadNotFoundResponse();
  }
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/replies
 *
 * Sends one Reply with `{ body, clientMessageId }` as a Conversation member and
 * requires a same-origin `Origin`. The root must be a root Message in this
 * Conversation; a Reply ID or a root from another Conversation is rejected with
 * `404 thread_not_found`. A Tombstoned root is still readable, but new Replies
 * to it are rejected with `409 message_deleted`; an idempotent replay of a
 * Reply that already exists still returns that Reply. A new Reply returns
 * `201 { message, thread }`; a
 * compatible retry returns the original Reply with `200` and the root's current
 * Thread summary; reusing the key for another Conversation, body, or root
 * returns `409 client_message_id_conflict`. Bodies and client keys are never
 * logged or echoed in errors.
 */
export async function handleConversationThreadReplies(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_REPLY_METHODS,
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

  const validation = validateSendReplyInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.sendReply({
    actingUserId: authentication.auth.identity.user.id,
    conversationId,
    rootMessageId,
    messageId: generateId("msg"),
    body: validation.values.body,
    attachmentIds: validation.values.attachmentIds,
    clientMessageId: validation.values.clientMessageId,
  });
  switch (result.status) {
    case "created": {
      const responseBody: SendReplyResponse = { message: result.message, thread: result.thread };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "replayed": {
      const responseBody: SendReplyResponse = { message: result.message, thread: result.thread };
      return jsonResponse(responseBody);
    }
    case "invalid_attachments":
      return attachmentClaimErrorResponse(result.reason);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return conversationNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
    case "thread_not_found":
      return threadNotFoundResponse();
    case "message_deleted":
      return messageDeletedResponse();
  }
}
