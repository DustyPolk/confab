/**
 * Channel Whiteboard routes.
 */
import {
  MAX_WHITEBOARDS_PER_CHANNEL,
  MAX_WHITEBOARD_ELEMENTS,
  MAX_WHITEBOARD_ELEMENT_SIZE,
  MAX_WHITEBOARD_SAVE_BYTES,
  validateSaveElementsInput,
  validateWhiteboardInput,
  type DeleteWhiteboardResponse,
  type SaveWhiteboardElementsResponse,
  type WhiteboardDetailResponse,
  type WhiteboardElement,
  type WhiteboardListResponse,
  type WhiteboardResponse,
} from "../../shared/whiteboards";
import {
  activeMembershipRequiredResponse,
  channelMemberRequiredResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";

type WhiteboardParams = ApiAuthContext<{ readonly whiteboardId: string }>;
type ChannelParams = ApiAuthContext<{ readonly channelId: string }>;

/**
 * Access failures for a Whiteboard ID. One in a private Channel the caller
 * cannot see answers exactly like one that does not exist.
 */
function accessErrorResponse(status: "forbidden" | "not_found" | "member_required"): Response {
  switch (status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "not_found":
      return errorResponse(404, "whiteboard_not_found", "Whiteboard not found.");
  }
}

function throttledResponse(retryAfterSeconds: number): Response {
  return rateLimitedResponse(retryAfterSeconds, "Too many Whiteboard changes. Try again shortly.");
}

function parseElements(documents: readonly string[]): WhiteboardElement[] {
  return documents.map((json) => JSON.parse(json) as WhiteboardElement);
}

/** GET /api/channels/:channelId/whiteboards */
export async function handleWhiteboardsList({
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const result = await workspace.listWhiteboards({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
  });
  if (result.status !== "ok") {
    return conversationAccessErrorResponse(result.status);
  }
  const body: WhiteboardListResponse = { whiteboards: result.whiteboards };
  return jsonResponse(body);
}

/** POST /api/channels/:channelId/whiteboards */
export async function handleWhiteboardCreate({
  request,
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateWhiteboardInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.createWhiteboard({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
    whiteboardId: generateId("wbd"),
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: WhiteboardResponse = { whiteboard: result.whiteboard };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "limit_reached":
      return errorResponse(
        422,
        "whiteboard_limit_reached",
        `A Channel can have at most ${MAX_WHITEBOARDS_PER_CHANNEL} Whiteboards.`,
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return conversationAccessErrorResponse(result.status);
  }
}

/** GET /api/whiteboards/:whiteboardId, with an optional `?since=<version>`. */
export async function handleWhiteboardGet({
  request,
  auth,
  workspace,
  params,
}: WhiteboardParams): Promise<Response> {
  const rawSince = new URL(request.url).searchParams.get("since");
  const since = rawSince === null ? null : Number(rawSince);
  if (rawSince !== null && !(/^[0-9]+$/.test(rawSince) && Number.isSafeInteger(since))) {
    return validationErrorResponse({ since: "Must be a Whiteboard version." });
  }
  const result = await workspace.getWhiteboard({
    actingUserId: auth.identity.user.id,
    whiteboardId: params.whiteboardId,
    since,
  });
  if (result.status !== "ok") {
    return accessErrorResponse(result.status);
  }
  const body: WhiteboardDetailResponse = {
    whiteboard: result.whiteboard,
    elements: parseElements(result.elements),
  };
  return jsonResponse(body);
}

/** PATCH /api/whiteboards/:whiteboardId */
export async function handleWhiteboardRename({
  request,
  auth,
  workspace,
  params,
}: WhiteboardParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateWhiteboardInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.renameWhiteboard({
    actingUserId: auth.identity.user.id,
    whiteboardId: params.whiteboardId,
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: WhiteboardResponse = { whiteboard: result.whiteboard };
      return jsonResponse(responseBody);
    }
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}

/** DELETE /api/whiteboards/:whiteboardId */
export async function handleWhiteboardDelete({
  auth,
  workspace,
  params,
}: WhiteboardParams): Promise<Response> {
  const result = await workspace.deleteWhiteboard({
    actingUserId: auth.identity.user.id,
    whiteboardId: params.whiteboardId,
  });
  switch (result.status) {
    case "ok": {
      const body: DeleteWhiteboardResponse = { whiteboardId: result.whiteboardId };
      return jsonResponse(body);
    }
    case "not_allowed":
      return errorResponse(
        403,
        "whiteboard_delete_forbidden",
        "Only the Member who created this Whiteboard, or an Admin in a public Channel, can delete it.",
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}

/** POST /api/whiteboards/:whiteboardId/elements */
export async function handleWhiteboardSave({
  request,
  auth,
  workspace,
  params,
}: WhiteboardParams): Promise<Response> {
  const body = await readJsonObject(request, MAX_WHITEBOARD_SAVE_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateSaveElementsInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const elements = validation.values.elements.map((element) => ({
    id: element.id,
    version: element.version,
    versionNonce: element.versionNonce,
    isDeleted: element.isDeleted,
    json: JSON.stringify(element),
  }));
  if (elements.some((element) => element.json.length > MAX_WHITEBOARD_ELEMENT_SIZE)) {
    return errorResponse(422, "whiteboard_element_too_large", "One shape is too large to save.");
  }
  const result = await workspace.saveWhiteboardElements({
    actingUserId: auth.identity.user.id,
    whiteboardId: params.whiteboardId,
    elements,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: SaveWhiteboardElementsResponse = {
        whiteboard: result.whiteboard,
        newer: parseElements(result.newer),
      };
      return jsonResponse(responseBody);
    }
    case "too_many_elements":
      return errorResponse(
        422,
        "whiteboard_full",
        `A Whiteboard can hold at most ${MAX_WHITEBOARD_ELEMENTS} shapes.`,
      );
    case "too_large":
      return errorResponse(422, "whiteboard_full", "This Whiteboard has reached its size limit.");
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}
