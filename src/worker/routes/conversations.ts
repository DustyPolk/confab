import { activeMembershipRequiredResponse, jsonResponse, withAuth } from "../http";
import type { ConversationListResponse } from "../../shared/api";

/**
 * GET /api/conversations — sidebar summaries for the acting Member's joined
 * Channels (including `#general` and private Channels they belong to) followed
 * by existing DMs, with last-activity metadata and derived unread/mention counts.
 */
export function handleConversationsList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.listConversations({
      actingUserId: auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return activeMembershipRequiredResponse();
    }
    const body: ConversationListResponse = { conversations: result.conversations };
    return jsonResponse(body);
  });
}
