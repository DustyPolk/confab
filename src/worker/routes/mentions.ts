import {
  activeMembershipRequiredResponse,
  jsonResponse,
  validationErrorResponse,
  withAuth,
} from "../http";
import { parseMentionPageQuery } from "../../shared/mentions";
import type { MentionListResponse } from "../../shared/api";

/**
 * GET /api/mentions — returns the acting Member's direct Mentions newest-first,
 * one cursor-paged page at a time, filtered to currently accessible live Messages.
 */
export function handleMentionsList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const { searchParams } = new URL(request.url);
    const page = parseMentionPageQuery({
      before: searchParams.get("before"),
      limit: searchParams.get("limit"),
    });
    if (!page.ok) {
      return validationErrorResponse(page.fields);
    }

    const result = await workspace.listMentions({
      actingUserId: auth.identity.user.id,
      before: page.values.before,
      limit: page.values.limit,
    });
    if (result.status === "forbidden") {
      return activeMembershipRequiredResponse();
    }
    const body: MentionListResponse = {
      mentions: result.mentions,
      nextCursor: result.nextCursor,
    };
    return jsonResponse(body);
  });
}
