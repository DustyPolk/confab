/** Routes of Polls. One is made by sending a Message with `poll` (`handleConversationMessageSend`). */
import type { PollChangeResponse } from "../../shared/api";
import { readPollVote } from "../../shared/polls";
import type { PollChangeResult } from "../domain/poll-votes";
import type { RateLimited } from "../domain/channel-content";
import {
  errorResponse,
  jsonResponse,
  messageAccessErrorResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";

type MessageContext = ApiAuthContext<{ readonly messageId: string }>;

function answer(result: PollChangeResult | RateLimited): Response {
  switch (result.status) {
    case "ok": {
      const body: PollChangeResponse = { message: result.message };
      return jsonResponse(body);
    }
    case "poll_not_found":
      return errorResponse(404, "poll_not_found", "This Message has no Poll.");
    case "poll_closed":
      return errorResponse(409, "poll_closed", "This Poll is closed.");
    case "invalid_choice":
      return validationErrorResponse({ options: "This Poll doesn’t take these choices." });
    case "not_author":
      return errorResponse(403, "not_message_author", "Only the author can close a Poll.");
    case "message_deleted":
      return errorResponse(409, "message_deleted", "This Message was deleted.");
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, "Too many votes. Try again shortly.");
    default:
      return messageAccessErrorResponse(result.status);
  }
}

/** PUT /api/messages/:messageId/poll/vote: `{ "options": [0, 2] }`, all of the Member's choices, or none. */
export async function handlePollVote({ request, auth, workspace, params }: MessageContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const options = readPollVote(body.value);
  if (options === null) {
    return validationErrorResponse({ options: "Must be a list of different choices, by their place in the Poll." });
  }
  return answer(
    await workspace.voteInPoll({ actingUserId: auth.identity.user.id, messageId: params.messageId, options }),
  );
}

/** POST /api/messages/:messageId/poll/close: its author ends the voting. */
export async function handlePollClose({ auth, workspace, params }: MessageContext): Promise<Response> {
  return answer(
    await workspace.closePoll({ actingUserId: auth.identity.user.id, messageId: params.messageId }),
  );
}
