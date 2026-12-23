/** GET /api/threads: the Threads that the acting Member takes part in. */
import type { ThreadListResponse } from "../../shared/api";
import { parseThreadListQuery } from "../../shared/thread-list";
import {
  activeMembershipRequiredResponse,
  jsonResponse,
  rateLimitedResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";

export async function handleThreadList({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const query = parseThreadListQuery({
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
    unread: searchParams.get("unread"),
  });
  if (!query.ok) {
    return validationErrorResponse(query.fields);
  }
  const result = await workspace.listThreads({
    actingUserId: auth.identity.user.id,
    ...query.values,
  });
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many requests for your Threads. Try again later.",
      );
    case "ok": {
      const body: ThreadListResponse = {
        threads: result.threads,
        nextCursor: result.nextCursor,
      };
      return jsonResponse(body);
    }
  }
}
