import { resolveAdminInviteRateLimit, resolveInviteUrl } from "../config";
import type { Env } from "../env";
import {
  adminRequiredResponse,
  emailTakenResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  withAdmin,
} from "../http";
import { generateId, generateInviteToken, hashInviteToken } from "../security/tokens";
import { validateCreateInviteInput } from "../../shared/validation";
import type {
  CreateInviteResponse,
  InviteListResponse,
  RevokeInviteResponse,
} from "../../shared/api";

const INVITE_RATE_LIMIT_MESSAGE = "Too many invite requests. Try again later.";

/**
 * GET /api/admin/invites — lists invite metadata and derived statuses for an
 * active Admin. Never returns raw tokens, token hashes, or invite URLs.
 */
export function handleAdminInvitesList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.listInvites({
      actingUserId: auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return adminRequiredResponse();
    }
    const body: InviteListResponse = { invites: result.invites };
    return jsonResponse(body);
  });
}

/**
 * POST /api/admin/invites — creates a single-use 7-day invite for a normalized
 * email, rejecting emails that already belong to a User. The response is the
 * only place the raw token ever appears: in the URL fragment of `inviteUrl`,
 * built from APP_URL (never the request Host).
 */
export function handleAdminInviteCreate(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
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
    const result = await workspace.createInvite({
      inviteId: generateId("inv"),
      tokenHash,
      email: validation.values.email,
      createdBy: auth.identity.user.id,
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
        return emailTakenResponse();
      case "rate_limited":
        return rateLimitedResponse(result.retryAfterSeconds, INVITE_RATE_LIMIT_MESSAGE);
    }
  });
}

/**
 * DELETE /api/admin/invites/:inviteId — revokes a pending invite. Unknown ids
 * return 404; used, revoked, or expired invites return 409.
 */
export function handleAdminInviteRevoke(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  inviteId: string,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
    const limits = resolveAdminInviteRateLimit(env);
    const result = await workspace.revokeInvite({
      inviteId,
      actingUserId: auth.identity.user.id,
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
        return rateLimitedResponse(result.retryAfterSeconds, INVITE_RATE_LIMIT_MESSAGE);
    }
  });
}
