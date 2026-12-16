import { authenticateAdminRequest } from "../auth/admin";
import { rejectDisallowedOrigin } from "../auth/origin";
import { resolveAdminInviteRateLimit, resolveInviteUrl } from "../config";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { generateId, generateInviteToken, hashInviteToken } from "../security/tokens";
import { validateCreateInviteInput } from "../../shared/validation";
import type { CreateInviteResponse, InviteListResponse, RevokeInviteResponse } from "../../shared/api";

const ALLOWED_COLLECTION_METHODS = "GET, POST";
const ALLOWED_ITEM_METHODS = "DELETE";

function adminRequiredResponse(): Response {
  return errorResponse(403, "forbidden", "Admin access is required.");
}

function rateLimitedResponse(retryAfterSeconds: number): Response {
  return errorResponse(
    429,
    "rate_limited",
    "Too many invite requests. Try again later.",
    { "retry-after": String(retryAfterSeconds) },
  );
}

/**
 * GET /api/admin/invites — lists invite metadata and derived statuses for an
 * active Admin. Never returns raw tokens, token hashes, or invite URLs.
 *
 * POST /api/admin/invites — creates a single-use 7-day invite for a normalized
 * email, rejecting emails that already belong to a User. The response is the
 * only place the raw token ever appears: in the URL fragment of `inviteUrl`,
 * built from APP_URL (never the request Host).
 */
export async function handleAdminInvites(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method === "GET") {
    const authentication = await authenticateAdminRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.listInvites({
      actingUserId: authentication.auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return adminRequiredResponse();
    }
    const body: InviteListResponse = { invites: result.invites };
    return jsonResponse(body);
  }

  if (request.method === "POST") {
    return handleCreateInvite(request, env, ctx);
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_COLLECTION_METHODS,
  });
}

async function handleCreateInvite(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateAdminRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateCreateInviteInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  // Generate the raw token in the Worker and build the one-time link from
  // APP_URL before touching the DO: if links cannot be built, create nothing.
  const rawToken = generateInviteToken();
  const inviteUrl = resolveInviteUrl(env, rawToken);
  if (inviteUrl === null) {
    return errorResponse(
      500,
      "configuration_error",
      "Invite links are not configured for this deployment.",
    );
  }
  const tokenHash = await hashInviteToken(rawToken);

  const limits = resolveAdminInviteRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.createInvite({
    inviteId: generateId("inv"),
    tokenHash,
    email: validation.values.email,
    createdBy: authentication.auth.identity.user.id,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "created": {
      const responseBody: CreateInviteResponse = {
        invite: result.invite,
        inviteUrl,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "forbidden":
      return adminRequiredResponse();
    case "email_taken":
      return errorResponse(
        409,
        "email_taken",
        "That email address is already in use.",
        undefined,
        { email: "That email address is already in use." },
      );
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds);
  }
}

/**
 * DELETE /api/admin/invites/:inviteId — revokes a pending invite. Unknown ids
 * return 404; used, revoked, or expired invites return 409.
 */
export async function handleAdminInviteItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  inviteId: string,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_ITEM_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateAdminRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const limits = resolveAdminInviteRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.revokeInvite({
    inviteId,
    actingUserId: authentication.auth.identity.user.id,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "revoked": {
      const responseBody: RevokeInviteResponse = { invite: result.invite };
      return jsonResponse(responseBody);
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return errorResponse(404, "invite_not_found", "Invite not found.");
    case "not_pending":
      return errorResponse(
        409,
        "invite_not_pending",
        "Only pending invites can be revoked.",
      );
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds);
  }
}
