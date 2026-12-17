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
import { validateReadPositionInput } from "../../shared/validation";
import type { ConversationReadResponse, ThreadReadResponse } from "../../shared/api";

const ALLOWED_READ_METHODS = "POST";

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

function threadNotFoundResponse(): Response {
  return errorResponse(404, "thread_not_found", "Thread not found.");
}

/**
 * Reads and validates an optional read-position body for a POST read request:
 * `{}` (or an empty body) advances to the newest Message, while
 * `{ "sequence": <non-negative integer> }` advances to that sequence (capped at
 * the newest Message and never moving backward). Every other field is rejected
 * so a Member cannot address another User or another Conversation from the
 * body.
 */
async function readReadPositionRequest(
  request: Request,
): Promise<{ ok: true; sequence: number | null } | { ok: false; response: Response }> {
  const body = await readJsonObject(request, MAX_JSON_BODY_BYTES, { allowEmpty: true });
  if (!body.ok) {
    return { ok: false, response: body.response };
  }
  const validation = validateReadPositionInput(body.value);
  if (!validation.ok) {
    return { ok: false, response: validationErrorResponse(validation.fields) };
  }
  return { ok: true, sequence: validation.values.sequence };
}

/**
 * POST /api/conversations/:conversationId/read
 *
 * Advances the acting Member's Conversation read position monotonically, capped
 * at the newest Message. A same-origin `Origin` is required and Conversation
 * access follows the established rules: public Channel non-members get
 * `403 channel_member_required`, while unknown Conversations, private Channels
 * to non-members, and DMs to non-participants (including Admins) return the
 * byte-identical `404 channel_not_found`. The body is `{}` or
 * `{ "sequence": <non-negative integer> }`; older or already-read submissions
 * are safe no-ops. Returns `200 { "readState": ConversationReadState }` with
 * the acting Member's updated read position and derived unread/mention counts.
 * No other Member's state changes, and the response carries no emails or
 * Message bodies. The acting Member's other tabs receive `read-state.updated`.
 */
export async function handleConversationRead(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  conversationId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_READ_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_READ_METHODS,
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

  const parsed = await readReadPositionRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.markConversationRead({
    actingUserId: authentication.auth.identity.user.id,
    conversationId,
    requestedSequence: parsed.sequence,
  });
  switch (result.status) {
    case "ok": {
      const body: ConversationReadResponse = { readState: result.readState };
      return jsonResponse(body);
    }
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return conversationNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
  }
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/read
 *
 * Advances the acting Member's Thread read position monotonically, capped at
 * the Thread's newest Message. Conversation access and Thread-root validation
 * mirror Thread reads: unknown roots, Reply IDs, and roots from another
 * Conversation all return `404 thread_not_found`. A Conversation member who is
 * not a Thread participant gets `200 { "threadState": { participant: false,
 * readSequence: null, unreadReplyCount: 0, ... } }` and no state change
 * (marking read is a no-op for non-participants). Participants receive their
 * updated read position and derived unread Reply count; no other Member's state
 * changes and the response carries no emails or Message bodies. The acting
 * Member's other tabs receive `read-state.updated`.
 */
export async function handleThreadRead(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_READ_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_READ_METHODS,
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

  const parsed = await readReadPositionRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.markThreadRead({
    actingUserId: authentication.auth.identity.user.id,
    conversationId,
    rootMessageId,
    requestedSequence: parsed.sequence,
  });
  switch (result.status) {
    case "ok": {
      const body: ThreadReadResponse = { threadState: result.threadState };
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
