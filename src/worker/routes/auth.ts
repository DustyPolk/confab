/**
 * Authentication, signed-in profile, password, and User Avatar routes.
 */
import type { LogoutResponse, PasswordChangeResponse } from "../../shared/api";
import {
  MAX_AVATAR_BYTES,
  detectAvatarImageContentType,
} from "../../shared/avatar";
import {
  validatePasswordChangeInput,
  validateProfileUpdateInput,
  validateSignInInput,
} from "../../shared/validation";
import { toAuthSessionResponse } from "../auth/presentation";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  issueSessionToken,
  readSessionToken,
} from "../auth/session";
import { resolveClientIpKey, resolveCookieSecure, resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  errorResponse,
  getWorkspace,
  jsonResponse,
  rateLimitedResponse,
  readBoundedBytes,
  readJsonObject,
  unauthenticatedResponse,
  validationErrorResponse,
  type ApiAuthContext,
  type ApiPublicContext,
} from "../http";
import {
  hashPassword,
  performDummyPasswordVerification,
  verifyPassword,
} from "../security/password";
import { generateId, hashSessionToken } from "../security/tokens";
import {
  deleteAttachmentObject,
  getAvatarDownload,
  putAvatarBytes,
} from "../storage/attachments";
import type { Workspace } from "../workspace";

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

function avatarNotFoundResponse(): Response {
  return errorResponse(404, "avatar_not_found", "Avatar not found.");
}

async function discardFailedAvatarUpload(
  workspace: DurableObjectStub<Workspace>,
  env: Env,
  avatarId: string,
  userId: string,
  objectKey: string,
): Promise<void> {
  try {
    await workspace.discardPendingAvatar({ avatarId, userId });
  } catch {
    try {
      await deleteAttachmentObject(env.FILES, objectKey);
    } catch {
      // Cleanup stays best-effort if both the DO and R2 are unavailable; the
      // pending_avatars row guarantees expiry cleanup through the DO alarm.
    }
  }
}

/**
 * POST /api/auth/login — signs in an active Member with email and password and
 * starts a fresh server-side session in a new `HttpOnly; SameSite=Lax` cookie.
 *
 * Unknown emails, wrong passwords, and deactivated Memberships all return the
 * same generic 401 with no cookie. Unknown emails spend the same PBKDF2 work as
 * a real verification so timing does not reveal whether an account exists.
 */
export async function handleAuthLogin({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateSignInInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const targetedLimits = resolveRateLimit(env, "signIn");
  const ipLimits = resolveRateLimit(env, "signInIp");
  const emailGlobalLimits = resolveRateLimit(env, "signInEmailGlobal");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginSignIn({
    email: validation.values.email,
    clientIp,
    maxAttempts: targetedLimits.maxAttempts,
    windowSeconds: targetedLimits.windowSeconds,
    ipMaxAttempts: ipLimits.maxAttempts,
    ipWindowSeconds: ipLimits.windowSeconds,
    emailGlobalMaxAttempts: emailGlobalLimits.maxAttempts,
    emailGlobalWindowSeconds: emailGlobalLimits.windowSeconds,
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
    clientIp,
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
export function handleAuthMeGet({ env, auth }: ApiAuthContext): Response {
  return jsonResponse(toAuthSessionResponse(auth.identity), {
    headers: {
      "set-cookie": buildSessionCookie(auth.sessionToken, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}

/**
 * PATCH /api/auth/me — updates the signed-in User's display name only. Handle
 * and email are immutable; attempts to change them (or to set a password here)
 * are rejected with per-field 422 errors. Re-issues the rolling session cookie
 * and returns the refreshed session state.
 */
export async function handleAuthMePatch({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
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
  if (result.status === "rate_limited") {
    return rateLimitedResponse(
      result.retryAfterSeconds,
      "Too many profile update attempts. Try again later.",
    );
  }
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
}

/**
 * POST /api/auth/logout — revokes the current session, clears the session
 * cookie, and makes the presented token unusable afterward; other sessions for
 * the same User are unaffected.
 */
export async function handleAuthLogout({
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  await workspace.revokeSession({ sessionId: auth.sessionId });
  const body: LogoutResponse = { loggedOut: true };
  return jsonResponse(body, {
    headers: {
      "set-cookie": buildClearSessionCookie({ secure: resolveCookieSecure(env) }),
    },
  });
}

/**
 * POST /api/auth/me/password — verifies the signed-in User's current password,
 * installs a new salted hash, mints a rotated session token/cookie, and revokes
 * every prior session for that User. Throttled per User by deployment config.
 */
export async function handleChangePassword({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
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
}

/** PUT /api/auth/me/avatar — uploads and activates a new Avatar for the signed-in User. */
export async function handleAvatarUpload({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const read = await readBoundedBytes(request, MAX_AVATAR_BYTES);
  if (read.status === "too_large") {
    return errorResponse(
      413,
      "avatar_too_large",
      "Avatar images must be 5 MB or smaller.",
    );
  }
  if (read.status === "empty") {
    return errorResponse(400, "empty_avatar", "Avatar image is empty.");
  }
  if (read.status === "invalid") {
    return errorResponse(400, "invalid_upload", "Avatar upload is invalid.");
  }

  const detectedContentType = detectAvatarImageContentType(read.bytes);
  if (detectedContentType === null) {
    return errorResponse(
      422,
      "invalid_avatar_image",
      "Upload a valid PNG, JPEG, or WebP image.",
    );
  }

  const userId = auth.identity.user.id;
  const avatarId = generateId("avt");
  const objectKey = generateId("avtobj");

  // Reserve pending metadata and check per-Member throttling before writing
  // any bytes to R2 so interrupted uploads cannot leak permanent orphans.
  const reservation = await workspace.beginAvatarUpload({
    userId,
    avatarId,
    objectKey,
    contentType: detectedContentType,
    byteSize: read.bytes.byteLength,
  });
  if (reservation.status === "unauthenticated") {
    return unauthenticatedResponse();
  }
  if (reservation.status === "rate_limited") {
    return rateLimitedResponse(
      reservation.retryAfterSeconds,
      "Too many Avatar uploads. Please wait and try again.",
    );
  }

  const putResult = await putAvatarBytes(env.FILES, {
    objectKey,
    bytes: read.bytes,
  });
  if (putResult.status !== "stored") {
    await discardFailedAvatarUpload(workspace, env, avatarId, userId, objectKey);
    return errorResponse(
      500,
      "avatar_storage_failed",
      "Unable to store Avatar image right now.",
    );
  }

  let result;
  try {
    result = await workspace.setUserAvatar({
      userId,
      avatarId,
      objectKey,
      contentType: detectedContentType,
      byteSize: read.bytes.byteLength,
    });
  } catch (error) {
    await discardFailedAvatarUpload(workspace, env, avatarId, userId, objectKey);
    throw error;
  }

  if (result.status === "unauthenticated") {
    return unauthenticatedResponse();
  }
  if (result.status === "expired") {
    return errorResponse(
      409,
      "avatar_upload_expired",
      "Avatar upload expired before it completed. Please try again.",
    );
  }

  return jsonResponse(toAuthSessionResponse(result.identity), {
    headers: {
      "set-cookie": buildSessionCookie(auth.sessionToken, {
        secure: resolveCookieSecure(env),
      }),
    },
  });
}

/** DELETE /api/auth/me/avatar — removes the signed-in User's uploaded Avatar. */
export async function handleAvatarRemove({
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.removeUserAvatar({
    userId: auth.identity.user.id,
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
}

/** GET /api/avatars/:avatarId — streams an Avatar image to authenticated active Members. */
export async function handleAvatarDownload({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly avatarId: string }>): Promise<Response> {
  const resolved = await workspace.resolveAvatarDownload({
    actingUserId: auth.identity.user.id,
    avatarId: params.avatarId,
  });
  if (resolved.status === "forbidden") {
    return unauthenticatedResponse();
  }
  if (resolved.status !== "ok") {
    return avatarNotFoundResponse();
  }

  const download = await getAvatarDownload(env.FILES, {
    objectKey: resolved.objectKey,
    contentType: resolved.contentType,
  });
  if (download === null) {
    return avatarNotFoundResponse();
  }
  return new Response(download.body, { status: 200, headers: download.headers });
}
