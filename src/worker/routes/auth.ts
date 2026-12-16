import {
  resolveCookieSecure,
  resolvePasswordChangeRateLimit,
  resolveSignInRateLimit,
} from "../config";
import type { Env } from "../env";
import { WORKSPACE_INSTANCE_NAME } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { rejectDisallowedOrigin } from "../auth/origin";
import { toAuthSessionResponse } from "../auth/presentation";
import { authenticateRequest, unauthenticatedResponse } from "../auth/request";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  issueSessionToken,
  readSessionToken,
} from "../auth/session";
import { generateId, hashSessionToken } from "../security/tokens";
import {
  hashPassword,
  performDummyPasswordVerification,
  verifyPassword,
} from "../security/password";
import {
  validatePasswordChangeInput,
  validateProfileUpdateInput,
  validateSignInInput,
} from "../../shared/validation";
import type { LogoutResponse, PasswordChangeResponse } from "../../shared/api";

const ALLOWED_AUTH_ME_METHODS = "GET, PATCH";
const ALLOWED_LOGIN_METHODS = "POST";
const ALLOWED_LOGOUT_METHODS = "POST";
const ALLOWED_PASSWORD_CHANGE_METHODS = "POST";

function invalidCredentialsResponse(): Response {
  return errorResponse(401, "invalid_credentials", "Email or password is incorrect.");
}

function invalidCurrentPasswordResponse(): Response {
  return errorResponse(
    403,
    "invalid_current_password",
    "Current password is incorrect.",
    undefined,
    { currentPassword: "Current password is incorrect." },
  );
}

/**
 * POST /api/auth/login — signs in an active Member with email and password and
 * starts a fresh server-side session in a new `HttpOnly; SameSite=Lax` cookie.
 *
 * Unknown emails, wrong passwords, and deactivated Memberships all return the
 * same generic 401 with no cookie. Unknown emails spend the same PBKDF2 work as
 * a real verification so timing does not reveal whether an account exists.
 * Sign-in requires a same-origin Origin and is throttled by deployment config.
 */
export async function handleAuthLogin(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_LOGIN_METHODS,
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

  const validation = validateSignInInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolveSignInRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const attempt = await workspace.beginSignIn({
    email: validation.values.email,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  if (!attempt.allowed) {
    return errorResponse(
      429,
      "rate_limited",
      "Too many sign-in attempts. Try again later.",
      { "retry-after": String(attempt.retryAfterSeconds) },
    );
  }

  const { password } = validation.values;
  const candidate = attempt.candidate;
  if (candidate === null) {
    await performDummyPasswordVerification(password);
    return invalidCredentialsResponse();
  }

  const passwordMatches = await verifyPassword(password, candidate.passwordHash);
  if (!passwordMatches || candidate.membershipStatus !== "active") {
    return invalidCredentialsResponse();
  }

  const session = await issueSessionToken();
  const previousToken = readSessionToken(request);
  const completion = await workspace.completeSignIn({
    userId: candidate.userId,
    expectedPasswordHash: candidate.passwordHash,
    sessionId: generateId("ses"),
    sessionTokenHash: session.tokenHash,
    previousSessionTokenHash: previousToken === null ? null : await hashSessionToken(previousToken),
  });
  if (completion.status !== "created") {
    return invalidCredentialsResponse();
  }

  return jsonResponse(toAuthSessionResponse(completion.identity), {
    headers: {
      "set-cookie": buildSessionCookie(session.token, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}

/**
 * /api/auth/me — GET returns the signed-in User, Membership, Workspace, the
 * joined #general Channel, and effective capabilities, and re-issues the
 * rolling 30-day session cookie. PATCH updates the display name (see
 * handleAuthMePatch). Both require an active session cookie.
 */
export async function handleAuthMe(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "PATCH") {
    return handleAuthMePatch(request, env, ctx);
  }
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_AUTH_ME_METHODS,
    });
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  return jsonResponse(toAuthSessionResponse(authentication.auth.identity), {
    headers: {
      "set-cookie": buildSessionCookie(authentication.auth.sessionToken, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}

/**
 * PATCH /api/auth/me — updates the signed-in User's display name only. Handle
 * and email are immutable; attempts to change them (or to set a password here)
 * are rejected with per-field 422 errors. Requires an active session and a
 * same-origin Origin header, re-issues the rolling session cookie, and returns
 * the refreshed session state.
 */
async function handleAuthMePatch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateProfileUpdateInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.updateDisplayName({
    userId: authentication.auth.identity.user.id,
    displayName: validation.values.displayName,
  });
  if (result.status !== "updated") {
    return unauthenticatedResponse();
  }

  return jsonResponse(toAuthSessionResponse(result.identity), {
    headers: {
      "set-cookie": buildSessionCookie(authentication.auth.sessionToken, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}

/**
 * POST /api/auth/logout — revokes the current session, clears the session
 * cookie, and makes the presented token unusable afterward. Requires an active
 * session and a same-origin Origin header; other sessions for the same User are
 * unaffected.
 */
export async function handleAuthLogout(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_LOGOUT_METHODS,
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

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  await workspace.revokeSession({ sessionId: authentication.auth.sessionId });

  const body: LogoutResponse = { loggedOut: true };
  return jsonResponse(body, {
    headers: {
      "set-cookie": buildClearSessionCookie({ secure: resolveCookieSecure(env) }),
    },
  });
}

/**
 * POST /api/auth/me/password — verifies the signed-in User's current password,
 * installs a new salted hash, revokes the User's other sessions, and retains
 * the current session. Requires an active session and a same-origin Origin;
 * throttled per User by deployment config. Wrong current passwords never change
 * anything, and validation errors never reach the credential check.
 */
export async function handleChangePassword(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_PASSWORD_CHANGE_METHODS,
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

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validatePasswordChangeInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolvePasswordChangeRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const { identity, sessionToken, sessionId } = authentication.auth;
  const attempt = await workspace.beginPasswordChange({
    userId: identity.user.id,
    sessionId,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  if (attempt.status === "unauthenticated") {
    return unauthenticatedResponse();
  }
  if (attempt.status === "rate_limited") {
    return errorResponse(
      429,
      "rate_limited",
      "Too many password change attempts. Try again later.",
      { "retry-after": String(attempt.retryAfterSeconds) },
    );
  }

  const currentMatches = await verifyPassword(
    validation.values.currentPassword,
    attempt.passwordHash,
  );
  if (!currentMatches) {
    return invalidCurrentPasswordResponse();
  }

  // Only now, after the current password is verified, do we hash the new one.
  const newPasswordHash = await hashPassword(validation.values.newPassword);
  const completion = await workspace.completePasswordChange({
    userId: identity.user.id,
    sessionId,
    expectedPasswordHash: attempt.passwordHash,
    newPasswordHash,
  });
  if (completion.status === "unauthenticated") {
    return unauthenticatedResponse();
  }
  if (completion.status === "invalid_current_password") {
    return invalidCurrentPasswordResponse();
  }

  const responseBody: PasswordChangeResponse = { passwordChanged: true };
  return jsonResponse(responseBody, {
    headers: {
      "set-cookie": buildSessionCookie(sessionToken, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}
