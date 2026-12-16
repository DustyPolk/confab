import { rejectDisallowedOrigin } from "../auth/origin";
import { buildClearSessionCookie, readSessionToken } from "../auth/session";
import {
  resolveCookieSecure,
  resolvePasswordResetAcceptRateLimit,
  resolvePasswordResetInspectRateLimit,
} from "../config";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { hashPassword } from "../security/password";
import { hashPasswordResetToken, hashSessionToken } from "../security/tokens";
import {
  validatePasswordResetAcceptInput,
  validateResetTokenInput,
} from "../../shared/validation";
import type {
  PasswordResetAcceptResponse,
  PasswordResetInspectResponse,
} from "../../shared/api";

const ALLOWED_RESET_METHODS = "POST";

/** Generic failure shared by unknown, malformed, used, revoked, expired, and deactivated links. */
function resetUnavailableResponse(): Response {
  return errorResponse(
    404,
    "password_reset_unavailable",
    "This password reset link is invalid or has expired.",
  );
}

/**
 * POST /api/password-resets/inspect — public inspection of a single-use
 * password-reset link. The raw token arrives only in the JSON body (never in
 * paths or queries) and is hashed before lookup. A valid pending link returns
 * its bound email, Workspace name, and expiry; every unavailable state shares
 * one generic failure that leaks no email or Workspace. Same-origin Origin is
 * required and inspection is throttled by deployment config.
 */
export async function handlePasswordResetInspect(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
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

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateResetTokenInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const tokenHash = await hashPasswordResetToken(validation.values.token);
  const limits = resolvePasswordResetInspectRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.inspectPasswordReset({
    tokenHash,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "valid": {
      const responseBody: PasswordResetInspectResponse = {
        valid: true,
        email: result.email,
        workspaceName: result.workspaceName,
        expiresAt: result.expiresAt,
      };
      return jsonResponse(responseBody);
    }
    case "unavailable":
      return resetUnavailableResponse();
    case "rate_limited":
      return errorResponse(
        429,
        "rate_limited",
        "Too many password reset checks. Try again later.",
        { "retry-after": String(result.retryAfterSeconds) },
      );
  }
}

/**
 * POST /api/password-resets/accept — public acceptance of a single-use
 * password-reset link. The raw token and new password arrive only in the JSON
 * body; email, Handle, and display name cannot be changed through a reset and
 * are rejected if supplied. The route follows Origin → parse/validate →
 * throttle → KDF → DO transaction: the DO consumes the acceptance attempt and
 * checks the pending link and active Membership before the Worker spends
 * PBKDF2 work; the final transaction re-checks everything atomically, installs
 * the new salted password hash, consumes the link, revokes every session for
 * the User, and clears the acceptance throttle window. No session is started:
 * the User then signs in with the new password.
 */
export async function handlePasswordResetAccept(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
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

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validatePasswordResetAcceptInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const { token, password } = validation.values;
  const tokenHash = await hashPasswordResetToken(token);

  const limits = resolvePasswordResetAcceptRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const attempt = await workspace.beginPasswordResetAccept({
    tokenHash,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (attempt.status) {
    case "ok":
      break;
    case "unavailable":
      return resetUnavailableResponse();
    case "rate_limited":
      return errorResponse(
        429,
        "rate_limited",
        "Too many password reset attempts. Try again later.",
        { "retry-after": String(attempt.retryAfterSeconds) },
      );
  }

  // Only after the token and Membership pass the preliminary check do we
  // spend time on the password KDF.
  const newPasswordHash = await hashPassword(password);
  const presentedToken = readSessionToken(request);
  const presentedSessionTokenHash =
    presentedToken === null ? null : await hashSessionToken(presentedToken);
  const completion = await workspace.completePasswordResetAccept({
    tokenHash,
    newPasswordHash,
    presentedSessionTokenHash,
  });
  switch (completion.status) {
    case "unavailable":
      return resetUnavailableResponse();
    case "changed": {
      const responseBody: PasswordResetAcceptResponse = { passwordReset: true };
      const headers: Record<string, string> = {};
      if (completion.clearSessionCookie) {
        headers["set-cookie"] = buildClearSessionCookie({
          secure: resolveCookieSecure(env),
        });
      }
      return jsonResponse(responseBody, { headers });
    }
  }
}
