import { authenticateAdminRequest } from "../auth/admin";
import { rejectDisallowedOrigin } from "../auth/origin";
import { resolveAdminMemberRateLimit, resolveResetUrl } from "../config";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { generateId, generatePasswordResetToken, hashPasswordResetToken } from "../security/tokens";
import { validateMemberUpdateInput } from "../../shared/validation";
import type {
  AdminMemberListResponse,
  CreatePasswordResetResponse,
  UpdateMemberResponse,
} from "../../shared/api";

const ALLOWED_COLLECTION_METHODS = "GET";
const ALLOWED_ITEM_METHODS = "PATCH";
const ALLOWED_RESET_METHODS = "POST";

function adminRequiredResponse(): Response {
  return errorResponse(403, "forbidden", "Admin access is required.");
}

function rateLimitedResponse(retryAfterSeconds: number, message: string): Response {
  return errorResponse(429, "rate_limited", message, {
    "retry-after": String(retryAfterSeconds),
  });
}

function memberNotFoundResponse(): Response {
  return errorResponse(404, "member_not_found", "Member not found.");
}

/**
 * /api/admin/members — GET lists every Member (active and deactivated) with
 * email, role, status, timestamps, derived Avatar, and latest password-reset
 * metadata. Admin-only; this is the only email-bearing member surface. Non-Admins
 * receive 403 before any member data is read, and unauthenticated callers 401.
 */
export async function handleAdminMembers(
  request: Request,
  _env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_COLLECTION_METHODS,
    });
  }

  const authentication = await authenticateAdminRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.listAdminMembers({
    actingUserId: authentication.auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return adminRequiredResponse();
  }
  const body: AdminMemberListResponse = { members: result.members };
  return jsonResponse(body);
}

/**
 * PATCH /api/admin/members/:userId — changes a Membership's role and/or
 * active status. Requires an active Admin and a same-origin Origin. Enforces
 * the last-active-Admin invariant, revokes all sessions (and pending reset
 * links) on deactivation inside the same DO transaction, and is throttled per
 * Admin by deployment configuration. Identity fields and passwords cannot be
 * changed here and are rejected with per-field validation errors.
 */
export async function handleAdminMemberItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  userId: string,
): Promise<Response> {
  if (request.method !== "PATCH") {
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

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateMemberUpdateInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolveAdminMemberRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.updateMember({
    actingUserId: authentication.auth.identity.user.id,
    targetUserId: userId,
    role: validation.values.role,
    status: validation.values.status,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "updated": {
      const responseBody: UpdateMemberResponse = { member: result.member };
      return jsonResponse(responseBody);
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return memberNotFoundResponse();
    case "last_admin":
      return errorResponse(
        409,
        "last_admin",
        "At least one active Admin must remain in the Workspace.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many member changes. Try again later.",
      );
  }
}

/**
 * POST /api/admin/members/:userId/password-resets — creates a single-use 7-day
 * reset link for an active Member. The response is the only place the raw
 * token appears: in the URL fragment of `resetUrl`, built from APP_URL (never
 * the request Host). Any older pending link for that Member is revoked.
 * Requires an active Admin and a same-origin Origin, and shares the per-Admin
 * member-mutation throttle window with PATCH member updates.
 */
export async function handleAdminMemberPasswordReset(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  userId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_RESET_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_RESET_METHODS,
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

  // Generate the raw token in the Worker and build the one-time link from
  // APP_URL before touching the DO: if links cannot be built, create nothing.
  const rawToken = generatePasswordResetToken();
  const resetUrl = resolveResetUrl(env, rawToken);
  if (resetUrl === null) {
    return errorResponse(
      500,
      "configuration_error",
      "Password reset links are not configured for this deployment.",
    );
  }
  const tokenHash = await hashPasswordResetToken(rawToken);

  const limits = resolveAdminMemberRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.createPasswordReset({
    actingUserId: authentication.auth.identity.user.id,
    targetUserId: userId,
    resetId: generateId("pwr"),
    tokenHash,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "created": {
      const responseBody: CreatePasswordResetResponse = {
        reset: result.reset,
        resetUrl,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return memberNotFoundResponse();
    case "member_deactivated":
      return errorResponse(
        409,
        "member_deactivated",
        "Deactivated Members cannot receive a password reset link. Reactivate the Member first.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many password reset requests. Try again later.",
      );
  }
}
