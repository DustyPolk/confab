import { buildClearSessionCookie, readSessionToken } from "../auth/session";
import { resolveClientIpKey, resolveCookieSecure, resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  errorResponse,
  getWorkspace,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
} from "../http";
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
 * paths or queries) and is hashed before lookup.
 */
export async function handlePasswordResetInspect(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateResetTokenInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const tokenHash = await hashPasswordResetToken(validation.values.token);
  const limits = resolveRateLimit(env, "passwordResetInspect");
  const clientIp = resolveClientIpKey(request, env);
  const result = await getWorkspace(ctx).inspectPasswordReset({
    tokenHash,
    clientIp,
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
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many password reset checks. Try again later.",
      );
  }
}

/**
 * POST /api/password-resets/accept — public acceptance of a single-use
 * password-reset link. Validates the pending link and active Membership before
 * spending PBKDF2 work, then atomically installs the new password hash,
 * consumes the link, and revokes every session for the User.
 */
export async function handlePasswordResetAccept(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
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

  const limits = resolveRateLimit(env, "passwordResetAccept");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginPasswordResetAccept({
    tokenHash,
    clientIp,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (attempt.status) {
    case "ok":
      break;
    case "unavailable":
      return resetUnavailableResponse();
    case "rate_limited":
      return rateLimitedResponse(
        attempt.retryAfterSeconds,
        "Too many password reset attempts. Try again later.",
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
