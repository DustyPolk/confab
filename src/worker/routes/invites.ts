import { rejectDisallowedOrigin } from "../auth/origin";
import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie, issueSessionToken, readSessionToken } from "../auth/session";
import { resolveCookieSecure, resolveInviteAcceptRateLimit, resolveInviteInspectRateLimit } from "../config";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { hashPassword } from "../security/password";
import { generateId, hashInviteToken, hashSessionToken } from "../security/tokens";
import {
  validateInviteAcceptInput,
  validateInviteTokenInput,
} from "../../shared/validation";
import type { InviteInspectResponse } from "../../shared/api";

const ALLOWED_INVITE_METHODS = "POST";

/** Generic failure shared by unknown, malformed, used, revoked, and expired invites. */
function inviteUnavailableResponse(): Response {
  return errorResponse(404, "invite_unavailable", "This invite link is invalid or has expired.");
}

function emailTakenResponse(): Response {
  return errorResponse(
    409,
    "email_taken",
    "An account already exists for this email address.",
    undefined,
    { email: "An account already exists for this email address." },
  );
}

function handleTakenResponse(): Response {
  return errorResponse(409, "handle_taken", "That handle is already in use.", undefined, {
    handle: "That handle is already in use.",
  });
}

/**
 * POST /api/invites/inspect — public inspection of a single-use invite. The
 * raw token arrives only in the JSON body (never in paths or queries) and is
 * hashed before lookup. A valid pending invite returns its bound email,
 * Workspace name, and expiry; every unavailable state shares one generic
 * failure that leaks no email or Workspace. Same-origin Origin is required and
 * inspection is throttled by deployment config.
 */
export async function handleInviteInspect(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_INVITE_METHODS,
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

  const validation = validateInviteTokenInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const tokenHash = await hashInviteToken(validation.values.token);
  const limits = resolveInviteInspectRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.inspectInvite({
    tokenHash,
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
      return errorResponse(
        429,
        "rate_limited",
        "Too many invite checks. Try again later.",
        { "retry-after": String(result.retryAfterSeconds) },
      );
  }
}

/**
 * POST /api/invites/accept — public acceptance of a single-use invite. The raw
 * token, chosen Handle, display name, and password arrive only in the JSON
 * body; the bound email comes from the invite and may not be supplied or
 * changed. The route follows Origin → parse/validate → throttle → KDF → DO
 * transaction: the DO consumes the acceptance attempt and validates the invite,
 * bound email, and Handle before the Worker spends PBKDF2 work; the final
 * transaction re-checks everything atomically, creates the User and active
 * Member Membership, joins `#general`, consumes the invite, and starts a fresh
 * session in an HttpOnly/SameSite/Lax cookie.
 */
export async function handleInviteAccept(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_INVITE_METHODS,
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

  const validation = validateInviteAcceptInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const { token, handle, displayName, password } = validation.values;
  const tokenHash = await hashInviteToken(token);

  const limits = resolveInviteAcceptRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const attempt = await workspace.beginInviteAccept({
    tokenHash,
    handle,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (attempt.status) {
    case "ok":
      break;
    case "unavailable":
      return inviteUnavailableResponse();
    case "email_taken":
      return emailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
    case "rate_limited":
      return errorResponse(
        429,
        "rate_limited",
        "Too many invite attempts. Try again later.",
        { "retry-after": String(attempt.retryAfterSeconds) },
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
      return emailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
  }
}
