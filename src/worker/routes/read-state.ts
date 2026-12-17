import {
  MAX_JSON_BODY_BYTES,
  conversationAccessErrorResponse,
  jsonResponse,
  readJsonObject,
  threadNotFoundResponse,
  validationErrorResponse,
  withAuth,
} from "../http";
import { validateReadPositionInput } from "../../shared/validation";
import type { ConversationReadResponse, ThreadReadResponse } from "../../shared/api";

/**
 * Reads and validates an optional read-position body for a POST read request:
 * `{}` (or an empty body) advances to the newest Message, while
 * `{ "sequence": <non-negative integer> }` advances to that sequence.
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
 * POST /api/conversations/:conversationId/read — advances the acting Member's
 * Conversation read position monotonically, capped at the newest Message.
 */
export function handleConversationRead(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const parsed = await readReadPositionRequest(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const result = await workspace.markConversationRead({
      actingUserId: auth.identity.user.id,
      conversationId,
      requestedSequence: parsed.sequence,
    });
    switch (result.status) {
      case "ok": {
        const body: ConversationReadResponse = { readState: result.readState };
        return jsonResponse(body);
      }
      case "forbidden":
      case "not_found":
      case "member_required":
        return conversationAccessErrorResponse(result.status);
    }
  });
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/read —
 * advances the acting Member's Thread read position monotonically.
 */
export function handleThreadRead(
  request: Request,
  ctx: ExecutionContext,
  conversationId: string,
  rootMessageId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const parsed = await readReadPositionRequest(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const result = await workspace.markThreadRead({
      actingUserId: auth.identity.user.id,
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
      case "not_found":
      case "member_required":
        return conversationAccessErrorResponse(result.status);
      case "thread_not_found":
        return threadNotFoundResponse();
    }
  });
}
