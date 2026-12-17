import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse } from "../http";
import type { ConversationListResponse } from "../../shared/api";

const ALLOWED_CONVERSATION_METHODS = "GET";

/**
 * GET /api/conversations — sidebar summaries for the acting Member's joined
 * Channels (including `#general` and private Channels they belong to) followed
 * by existing DMs, with last-activity metadata and the derived `unreadCount`
 * (root Messages after the Member's Conversation read position, excluding own
 * Messages and Tombstones; Replies never contribute). `unreadMentionCount` is
 * the Member's derived unread direct-Mention count for each Conversation: root
 * Mentions after its read position plus Reply Mentions after their Thread
 * participant read position, excluding Tombstones. Both counts are recomputed
 * on every read and never leak another Member's state.
 */
export async function handleConversations(
  request: Request,
  _env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_CONVERSATION_METHODS,
    });
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.listConversations({
    actingUserId: authentication.auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return errorResponse(403, "forbidden", "An active Membership is required.");
  }
  const body: ConversationListResponse = { conversations: result.conversations };
  return jsonResponse(body);
}
