import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie, issueSessionToken, readSessionToken } from "../auth/session";
import { resolveClientIpKey, resolveCookieSecure, resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  emailTakenResponse,
  errorResponse,
  getWorkspace,
  handleTakenResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
} from "../http";
import { hashPassword } from "../security/password";
import { generateId, hashInviteToken, hashSessionToken } from "../security/tokens";
import {
  validateInviteAcceptInput,
  validateInviteTokenInput,
} from "../../shared/validation";
import type { InviteInspectResponse } from "../../shared/api";

/** Generic failure shared by unknown, malformed, used, revoked, and expired invites. */
function inviteUnavailableResponse(): Response {
  return errorResponse(404, "invite_unavailable", "This invite link is invalid or has expired.");
}

function inviteEmailTakenResponse(): Response {
  return emailTakenResponse("An account already exists for this email address.");
}

/**
 * POST /api/invites/inspect — public inspection of a single-use invite. The
 * raw token arrives only in the JSON body (never in paths or queries) and is
 * hashed before lookup.
 */
export async function handleInviteInspect(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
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
export async function handleInviteAccept(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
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
  const previousToken = readSessionToken(request);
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
  });

  switch (completion.status) {
    case "created":
      return jsonResponse(toAuthSessionResponse(completion.identity), {
        status: 201,
        headers: {
          "set-cookie": buildSessionCookie(session.token, {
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
