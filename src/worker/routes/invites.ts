/**
 * Invite and password-reset link routes: Admin Invite management plus public
 * one-time Invite and password-reset inspection and acceptance.
 */
import type {
  AdminResetNoticeResponse,
  CancelAdminResetResponse,
  CreateInviteResponse,
  InviteInspectResponse,
  InviteListResponse,
  PasswordResetAcceptResponse,
  PasswordResetInspectResponse,
  ResendInviteResponse,
  RevokeInviteResponse,
} from "../../shared/api";
import {
  validateCreateInviteInput,
  validateInviteAcceptInput,
  validateInviteTokenInput,
  validatePasswordResetAcceptInput,
  validateResetTokenInput,
} from "../../shared/validation";
import { toAuthSessionResponse } from "../auth/presentation";
import { readSessionDevice } from "../auth/device";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  issueSessionToken,
  readSessionToken,
} from "../auth/session";
import {
  resolveClientIpKey,
  resolveCookieSecure,
  resolveInviteUrl,
  resolveRateLimit,
} from "../config";
import {
  adminRequiredResponse,
  emailTakenResponse,
  errorResponse,
  getWorkspace,
  handleTakenResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
  type ApiPublicContext,
} from "../http";
import { ADMIN_SEND_DEADLINE_MS, buildInviteEmail, deliverEmail } from "../mail";
import { hashPassword } from "../security/password";
import {
  generateId,
  generateInviteToken,
  hashInviteToken,
  hashPasswordResetToken,
  hashSessionToken,
} from "../security/tokens";

const INVITE_RATE_LIMIT_MESSAGE = "Too many invite requests. Try again later.";

/** Generic failure shared by unknown, malformed, used, revoked, and expired invites. */
function inviteUnavailableResponse(): Response {
  return errorResponse(404, "invite_unavailable", "This invite link is invalid or has expired.");
}

function inviteEmailTakenResponse(): Response {
  return emailTakenResponse("An account already exists for this email address.");
}

/** Generic failure shared by unknown, malformed, used, revoked, expired, and deactivated links. */
function resetUnavailableResponse(): Response {
  return errorResponse(
    404,
    "password_reset_unavailable",
    "This password reset link is invalid or has expired.",
  );
}

/**
 * GET /api/admin/invites — lists invite metadata and derived statuses for an
 * active Admin. Never returns raw tokens, token hashes, or invite URLs.
 */
export async function handleAdminInvitesList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listInvites({
    actingUserId: auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return adminRequiredResponse();
  }
  const body: InviteListResponse = { invites: result.invites };
  return jsonResponse(body);
}

/**
 * POST /api/admin/invites — creates a single-use 7-day invite for a normalized
 * email, rejecting emails that already belong to a User. The response is the
 * only place the raw token ever appears: in the URL fragment of `inviteUrl`,
 * built from APP_URL (never the request Host).
 */
export async function handleAdminInviteCreate({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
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

  const limits = resolveRateLimit(env, "adminInvite");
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
      const delivery = await deliverEmail(env, "invite", () =>
        buildInviteEmail({
          to: result.invite.email,
          workspaceName: auth.identity.workspace.name,
          inviterName: auth.identity.user.displayName,
          inviteUrl,
          expiresAt: result.invite.expiresAt,
        }),
        { deadlineMs: ADMIN_SEND_DEADLINE_MS },
      );
      const responseBody: CreateInviteResponse = {
        invite: result.invite,
        inviteUrl,
        delivery,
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
}

/**
 * POST /api/admin/invites/:inviteId/resend — replaces a pending invite with a
 * fresh one for the same email and emails the new link. Raw tokens are never
 * stored, so the old link cannot be sent again; the Durable Object revokes it
 * and creates the replacement in one transaction. Like create, the response is
 * the only place the new raw token appears, and a failed send changes nothing:
 * the new invite stays valid and its link is returned for the Admin to share.
 */
export async function handleAdminInviteResend({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly inviteId: string }>): Promise<Response> {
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

  const limits = resolveRateLimit(env, "adminInviteResend");
  const result = await workspace.resendInvite({
    inviteId: params.inviteId,
    newInviteId: generateId("inv"),
    newTokenHash: tokenHash,
    actingUserId: auth.identity.user.id,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "resent": {
      const delivery = await deliverEmail(env, "invite_resend", () =>
        buildInviteEmail({
          to: result.invite.email,
          workspaceName: auth.identity.workspace.name,
          inviterName: auth.identity.user.displayName,
          inviteUrl,
          expiresAt: result.invite.expiresAt,
        }),
        { deadlineMs: ADMIN_SEND_DEADLINE_MS },
      );
      const responseBody: ResendInviteResponse = {
        invite: result.invite,
        revokedInvite: result.revokedInvite,
        inviteUrl,
        delivery,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return errorResponse(404, "invite_not_found", "Invite not found.");
    case "not_pending":
      return errorResponse(
        409,
        "invite_not_pending",
        "Only pending invites can be resent.",
      );
    case "email_taken":
      return emailTakenResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many invite resends. Try again later.",
      );
  }
}

/**
 * DELETE /api/admin/invites/:inviteId — revokes a pending invite. Unknown ids
 * return 404; used, revoked, or expired invites return 409.
 */
export async function handleAdminInviteRevoke({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly inviteId: string }>): Promise<Response> {
  const limits = resolveRateLimit(env, "adminInvite");
  const result = await workspace.revokeInvite({
    inviteId: params.inviteId,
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
}

/**
 * POST /api/invites/inspect — public inspection of a single-use invite. The
 * raw token arrives only in the JSON body (never in paths or queries) and is
 * hashed before lookup.
 */
export async function handleInviteInspect({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateInviteTokenInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const tokenHash = await hashInviteToken(validation.values.token);
  const limits = resolveRateLimit(env, "inviteInspect");
  const clientIp = resolveClientIpKey(request, env);
  const result = await getWorkspace(ctx).inspectInvite({
    tokenHash,
    clientIp,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "valid": {
      const responseBody: InviteInspectResponse = {
        valid: true,
        email: result.email,
        workspaceName: result.workspaceName,
        expiresAt: result.expiresAt,
      };
      return jsonResponse(responseBody);
    }
    case "unavailable":
      return inviteUnavailableResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many invite checks. Try again later.",
      );
  }
}

/**
 * POST /api/invites/accept — public acceptance of a single-use invite. The DO
 * consumes the acceptance attempt and validates the invite, bound email, and
 * Handle before the Worker spends PBKDF2 work; the final transaction re-checks
 * everything atomically, creates the User and active Member Membership, joins
 * `#general`, consumes the invite, and starts a fresh session.
 */
export async function handleInviteAccept({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateInviteAcceptInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const { token, handle, displayName, password } = validation.values;
  const tokenHash = await hashInviteToken(token);

  const limits = resolveRateLimit(env, "inviteAccept");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginInviteAccept({
    tokenHash,
    handle,
    clientIp,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (attempt.status) {
    case "ok":
      break;
    case "unavailable":
      return inviteUnavailableResponse();
    case "email_taken":
      return inviteEmailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
    case "rate_limited":
      return rateLimitedResponse(
        attempt.retryAfterSeconds,
        "Too many invite attempts. Try again later.",
      );
  }

  // Only after the token, bound email, and Handle pass the preliminary check
  // do we spend time on the password KDF.
  const passwordHash = await hashPassword(password);
  const session = await issueSessionToken();
  const previousToken = readSessionToken(request, { secure: resolveCookieSecure(env) });
  const completion = await workspace.completeInviteAccept({
    tokenHash,
    handle,
    displayName,
    passwordHash,
    userId: generateId("usr"),
    sessionId: generateId("ses"),
    sessionTokenHash: session.tokenHash,
    previousSessionTokenHash:
      previousToken === null ? null : await hashSessionToken(previousToken),
    device: readSessionDevice(request),
  });

  switch (completion.status) {
    case "created":
      return jsonResponse(toAuthSessionResponse(completion.identity, env), {
        status: 201,
        headers: {
          "set-cookie": buildSessionCookie(session, {
            secure: resolveCookieSecure(env),
          }),
        },
      });
    case "unavailable":
      return inviteUnavailableResponse();
    case "email_taken":
      return inviteEmailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
  }
}

/**
 * POST /api/password-resets/inspect — public inspection of a single-use
 * password-reset link. The raw token arrives only in the JSON body (never in
 * paths or queries) and is hashed before lookup.
 */
export async function handlePasswordResetInspect({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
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
export async function handlePasswordResetAccept({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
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
  const presentedToken = readSessionToken(request, { secure: resolveCookieSecure(env) });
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

/** GET /api/auth/me/admin-reset — the pending reset link an Admin made for the signed-in Member. */
export async function handleAdminResetNoticeGet({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body: AdminResetNoticeResponse = {
    reset: await workspace.readAdminResetNotice(auth.identity.user.id),
  };
  return jsonResponse(body);
}

/**
 * DELETE /api/auth/me/admin-reset/:resetId — the Member cancels a reset link an
 * Admin made for them. Any id that is not that pending link answers 404 alike.
 */
export async function handleAdminResetCancel({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly resetId: string }>): Promise<Response> {
  const limits = resolveRateLimit(env, "adminResetCancel");
  const result = await workspace.cancelOwnAdminReset({
    userId: auth.identity.user.id,
    resetId: params.resetId,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (result.status) {
    case "cancelled": {
      const body: CancelAdminResetResponse = { cancelled: true };
      return jsonResponse(body);
    }
    case "not_found":
      return errorResponse(
        404,
        "password_reset_not_found",
        "This password reset link no longer works.",
      );
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, "Too many changes. Try again later.");
  }
}
