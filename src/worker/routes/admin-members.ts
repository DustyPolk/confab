import { resolveAdminMemberRateLimit, resolveResetUrl } from "../config";
import type { Env } from "../env";
import {
  adminRequiredResponse,
  errorResponse,
  jsonResponse,
  memberNotFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  withAdmin,
} from "../http";
import {
  generateId,
  generatePasswordResetToken,
  hashPasswordResetToken,
} from "../security/tokens";
import { validateMemberUpdateInput } from "../../shared/validation";
import type {
  AdminMemberListResponse,
  CreatePasswordResetResponse,
  UpdateMemberResponse,
} from "../../shared/api";

/**
 * GET /api/admin/members — lists every Member (active and deactivated) with
 * email, role, status, timestamps, derived Avatar, and latest password-reset
 * metadata. Admin-only; this is the only email-bearing member surface.
 */
export function handleAdminMembersList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.listAdminMembers({
      actingUserId: auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return adminRequiredResponse();
    }
    const body: AdminMemberListResponse = { members: result.members };
    return jsonResponse(body);
  });
}

/**
 * PATCH /api/admin/members/:userId — changes a Membership's role and/or active
 * status. Enforces the last-active-Admin invariant, revokes all sessions (and
 * pending reset links) on deactivation inside the same DO transaction, and is
 * throttled per Admin by deployment configuration.
 */
export function handleAdminMemberUpdate(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  userId: string,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateMemberUpdateInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const limits = resolveAdminMemberRateLimit(env);
    const result = await workspace.updateMember({
      actingUserId: auth.identity.user.id,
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
  });
}

/**
 * POST /api/admin/members/:userId/password-resets — creates a single-use 7-day
 * reset link for an active Member. The response is the only place the raw
 * token appears: in the URL fragment of `resetUrl`, built from APP_URL.
 */
export function handleAdminMemberPasswordReset(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  userId: string,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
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
    const result = await workspace.createPasswordReset({
      actingUserId: auth.identity.user.id,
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
  });
}
