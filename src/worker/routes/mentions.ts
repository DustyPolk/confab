import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, validationErrorResponse } from "../http";
import { parseMentionPageQuery } from "../../shared/mentions";
import type { MentionListResponse } from "../../shared/api";

const ALLOWED_MENTIONS_METHODS = "GET";

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

/**
 * GET /api/mentions
 *
 * Returns the acting Member's direct Mentions newest-first, one cursor-paged
 * page at a time: `{ "mentions": MentionItem[], "nextCursor": string | null }`.
 * `?limit=` defaults to 50 and caps at 100; `?before=<nextCursor>` pages older
 * Mentions with a stable, gap-free cursor. Each item carries the canonical
 * viewer-specific Message, Conversation context (joined Channel summary or
 * email-free DM counterpart), Thread context for Reply Mentions (root ID,
 * email-free author, body excerpt, Tombstone state), the Mention timestamp, and
 * derived `unread` status from Conversation/Thread read positions.
 *
 * Only Mentions in live Messages of Conversations the acting Member can
 * currently access appear: left or removed Channels, inaccessible private
 * Channels, DMs the Member does not participate in (including as an Admin),
 * Tombstoned Messages, and deleted Mentions are filtered out before paging, so
 * they never consume page slots or reveal their existence. Inactive Members
 * get `401` from session authentication; malformed cursors or limits return
 * `422 validation_failed`. Responses are `no-store`, never include emails or
 * Message bodies from inaccessible Conversations, and expose only the acting
 * Member's own Mentions.
 */
export async function handleMentions(
  request: Request,
  _env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== ALLOWED_MENTIONS_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_MENTIONS_METHODS,
    });
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const { searchParams } = new URL(request.url);
  const page = parseMentionPageQuery({
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.listMentions({
    actingUserId: authentication.auth.identity.user.id,
    before: page.values.before,
    limit: page.values.limit,
  });
  if (result.status === "forbidden") {
    return forbiddenResponse();
  }
  const body: MentionListResponse = {
    mentions: result.mentions,
    nextCursor: result.nextCursor,
  };
  return jsonResponse(body);
}
