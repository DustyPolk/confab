import {
  MAX_MESSAGE_JSON_BODY_BYTES,
  clientMessageIdConflictResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  readJsonObject,
  threadNotFoundResponse,
  validationErrorResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import { validateSendReplyInput } from "../../shared/validation";
import { parseMessagePageQuery } from "../../shared/messages";
import type { SendReplyResponse, ThreadResponse } from "../../shared/api";
import { attachmentClaimErrorResponse } from "./attachments";

/** A Tombstoned root keeps its Thread readable but accepts no new Replies. */
function messageDeletedResponse(): Response {
  return errorResponse(
    409,
    "message_deleted",
    "This Message was deleted and cannot receive Replies.",
  );
}

/**
 * GET /api/conversations/:conversationId/threads/:rootMessageId — returns the
 * root Message, Thread metadata, viewer Thread state, and one page of Replies.
 */
export function handleConversationThreadGet(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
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

    const result = await workspace.getThread({
      actingUserId: auth.identity.user.id,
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
      case "not_found":
      case "member_required":
        return conversationAccessErrorResponse(result.status);
      case "thread_not_found":
        return threadNotFoundResponse();
    }
  });
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/replies —
 * sends one idempotent Reply in a Thread for a Conversation member.
 */
export function handleConversationThreadReplySend(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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
      conversationId,
      rootMessageId,
      messageId: generateId("msg"),
      body: validation.values.body,
      attachmentIds: validation.values.attachmentIds,
      clientMessageId: validation.values.clientMessageId,
    });
    switch (result.status) {
      case "created": {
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
        return conversationAccessErrorResponse(result.status);
      case "thread_not_found":
        return threadNotFoundResponse();
      case "message_deleted":
        return messageDeletedResponse();
    }
  });
}
