import { resolveClientIpKey, resolveCookieSecure, resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  errorResponse,
  getWorkspace,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  unauthenticatedResponse,
  validationErrorResponse,
  withAuth,
} from "../http";
import { toAuthSessionResponse } from "../auth/presentation";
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
 */
export async function handleAuthLogin(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSignInInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const emailLimits = resolveRateLimit(env, "signIn");
  const ipLimits = resolveRateLimit(env, "signInIp");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginSignIn({
    email: validation.values.email,
    clientIp,
    maxAttempts: emailLimits.maxAttempts,
    windowSeconds: emailLimits.windowSeconds,
    ipMaxAttempts: ipLimits.maxAttempts,
    ipWindowSeconds: ipLimits.windowSeconds,
  });
  if (!attempt.allowed) {
    return rateLimitedResponse(
      attempt.retryAfterSeconds,
      "Too many sign-in attempts. Try again later.",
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
    previousSessionTokenHash:
      previousToken === null ? null : await hashSessionToken(previousToken),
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
 * GET /api/auth/me — returns the signed-in User, Membership, Workspace, the
 * joined `#general` Channel, and effective capabilities, and re-issues the
 * rolling 30-day session cookie.
 */
export function handleAuthMeGet(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, ({ auth }) =>
    jsonResponse(toAuthSessionResponse(auth.identity), {
      headers: {
        "set-cookie": buildSessionCookie(auth.sessionToken, {
          secure: resolveCookieSecure(env),
        }),
      },
    }),
  );
}

/**
 * PATCH /api/auth/me — updates the signed-in User's display name only. Handle
 * and email are immutable; attempts to change them (or to set a password here)
 * are rejected with per-field 422 errors. Re-issues the rolling session cookie
 * and returns the refreshed session state.
 */
export function handleAuthMePatch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateProfileUpdateInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const result = await workspace.updateDisplayName({
      userId: auth.identity.user.id,
      displayName: validation.values.displayName,
    });
    if (result.status !== "updated") {
      return unauthenticatedResponse();
    }

    return jsonResponse(toAuthSessionResponse(result.identity), {
      headers: {
        "set-cookie": buildSessionCookie(auth.sessionToken, {
          secure: resolveCookieSecure(env),
        }),
      },
    });
  });
}

/**
 * POST /api/auth/logout — revokes the current session, clears the session
 * cookie, and makes the presented token unusable afterward; other sessions for
 * the same User are unaffected.
 */
export function handleAuthLogout(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    await workspace.revokeSession({ sessionId: auth.sessionId });
    const body: LogoutResponse = { loggedOut: true };
    return jsonResponse(body, {
      headers: {
        "set-cookie": buildClearSessionCookie({ secure: resolveCookieSecure(env) }),
      },
    });
  });
}

/**
 * POST /api/auth/me/password — verifies the signed-in User's current password,
 * installs a new salted hash, mints a rotated session token/cookie, and revokes
 * every prior session for that User. Throttled per User by deployment config.
 */
export function handleChangePassword(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validatePasswordChangeInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const limits = resolveRateLimit(env, "passwordChange");
    const { identity, sessionId } = auth;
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
      return rateLimitedResponse(
        attempt.retryAfterSeconds,
        "Too many password change attempts. Try again later.",
      );
    }

    const currentMatches = await verifyPassword(
      validation.values.currentPassword,
      attempt.passwordHash,
    );
    if (!currentMatches) {
      return invalidCurrentPasswordResponse();
    }

    // Only now, after the current password is verified, do we hash the new one
    // and mint the rotated replacement session.
    const newPasswordHash = await hashPassword(validation.values.newPassword);
    const newSession = await issueSessionToken();
    const completion = await workspace.completePasswordChange({
      userId: identity.user.id,
      sessionId,
      expectedPasswordHash: attempt.passwordHash,
      newPasswordHash,
      newSessionId: generateId("ses"),
      newSessionTokenHash: newSession.tokenHash,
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
        "set-cookie": buildSessionCookie(newSession.token, {
          secure: resolveCookieSecure(env),
        }),
      },
    });
  });
}
