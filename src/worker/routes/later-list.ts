/** Routes of the acting Member's private Later list. */
import {
  MAX_LATER_ENTRIES,
  type LaterIdsResponse,
  type LaterListResponse,
  type RemoveFromLaterResponse,
  type SaveForLaterResponse,
} from "../../shared/api";
import { parseLaterPageQuery, validateSaveForLaterInput } from "../../shared/later-list";
import {
  MAX_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  errorResponse,
  jsonResponse,
  messageNotFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";

function refusal(
  result:
    | {
        status:
          | "forbidden"
          | "message_not_found"
          | "later_list_full"
          | "invalid_reminder_time";
      }
    | { status: "rate_limited"; retryAfterSeconds: number },
): Response {
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "later_list_full":
      return errorResponse(
        422,
        "later_list_full",
        `A Later list holds at most ${MAX_LATER_ENTRIES} Messages. Messages you can't open right now count too.`,
      );
    case "invalid_reminder_time":
      return validationErrorResponse({
        remindAt: "A Reminder must be in the future, and at most one year ahead.",
      });
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Later list requests. Try again later.",
      );
  }
}

/** GET /api/later: one page of the list, due entries first. */
export async function handleLaterList({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const page = parseLaterPageQuery({
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }
  const result = await workspace.listLater({
    actingUserId: auth.identity.user.id,
    ...page.values,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: LaterListResponse = { entries: result.entries, nextCursor: result.nextCursor };
  return jsonResponse(body);
}

/** GET /api/later/ids: the Messages on the list, for the Message menu and the mark. */
export async function handleLaterIds({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listLaterIds(auth.identity.user.id);
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: LaterIdsResponse = {
    messageIds: result.messageIds,
    reminders: result.reminders,
  };
  return jsonResponse(body);
}

/** PUT /api/later/:messageId: puts a Message on the list, and sets its Reminder. */
export async function handleLaterSave({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const parsed = await readJsonObject(request, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const input = validateSaveForLaterInput(parsed.value);
  if (!input.ok) {
    return validationErrorResponse(input.fields);
  }
  const result = await workspace.saveForLater({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
    ...input.values,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: SaveForLaterResponse = {
    messageId: params.messageId,
    savedAt: result.savedAt,
    reminder: result.reminder,
  };
  return jsonResponse(body);
}

/** DELETE /api/later/:messageId: takes a Message off the list. */
export async function handleLaterRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const result = await workspace.removeFromLater({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: RemoveFromLaterResponse = { messageId: params.messageId };
  return jsonResponse(body);
}
