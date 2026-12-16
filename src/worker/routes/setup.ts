import { rejectDisallowedOrigin } from "../auth/origin";
import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie, issueSessionToken } from "../auth/session";
import { resolveCookieSecure, resolveSetupRateLimit } from "../config";
import type { Env } from "../env";
import { WORKSPACE_INSTANCE_NAME } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { validateSetupInput } from "../../shared/validation";
import { hashPassword } from "../security/password";
import { generateId, hashSetupToken } from "../security/tokens";

const ALLOWED_SETUP_METHODS = "GET, POST";

function invalidSetupTokenResponse(): Response {
  return errorResponse(
    403,
    "invalid_setup_token",
    "The setup token is invalid or has expired. Check the latest startup logs for the current token.",
  );
}

/**
 * GET /api/setup — reports whether first-run setup is still required. Never
 * reveals the setup token, its hash, or any Workspace/user data.
 *
 * POST /api/setup — token-gated first-run setup. Requires a same-origin
 * Origin header, is throttled by deployment configuration, and verifies the
 * setup token before hashing the Admin password or creating any state.
 */
export async function handleSetup(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "GET") {
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const status = await workspace.getSetupStatus();
    return jsonResponse(status);
  }

  if (request.method === "POST") {
    return handleSetupPost(request, env, ctx);
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_SETUP_METHODS,
  });
}

async function handleSetupPost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const raw = body.value;
  const validation = validateSetupInput(raw);
  const submittedToken = typeof raw.setupToken === "string" ? raw.setupToken.trim() : "";
  const tokenHash = submittedToken.length > 0 ? await hashSetupToken(submittedToken) : null;

  const limits = resolveSetupRateLimit(env);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const attempt = await workspace.beginSetupAttempt({
    tokenHash,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  if (!attempt.setupRequired) {
    return errorResponse(
      409,
      "setup_already_completed",
      "Setup has already been completed for this deployment. Sign in instead.",
    );
  }

  if (!attempt.allowed) {
    return errorResponse(
      429,
      "rate_limited",
      "Too many setup attempts. Try again later.",
      { "retry-after": String(attempt.retryAfterSeconds) },
    );
  }

  if (!validation.ok) {
    // A missing token is an input error; a present-but-wrong token is an
    // authentication error and takes precedence over other field errors.
    if (validation.fields.setupToken === undefined && !attempt.tokenValid) {
      return invalidSetupTokenResponse();
    }
    return validationErrorResponse(validation.fields);
  }

  if (!attempt.tokenValid || tokenHash === null) {
    return invalidSetupTokenResponse();
  }

  // Only now, after a valid token and valid input, do we spend time on the
  // password KDF and create any state. The DO transaction re-checks the token
  // and setup state atomically, so concurrent requests cannot both succeed.
  const passwordHash = await hashPassword(validation.values.password);
  const session = await issueSessionToken();
  const completion = await workspace.completeSetup({
    tokenHash,
    workspaceId: generateId("wsp"),
    workspaceName: validation.values.workspaceName,
    userId: generateId("usr"),
    email: validation.values.email,
    handle: validation.values.handle,
    displayName: validation.values.displayName,
    passwordHash,
    sessionId: generateId("ses"),
    sessionTokenHash: session.tokenHash,
    generalConversationId: generateId("cnv"),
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
    case "already_completed":
      return errorResponse(
        409,
        "setup_already_completed",
        "Setup has already been completed for this deployment. Sign in instead.",
      );
    case "invalid_token":
      return invalidSetupTokenResponse();
    case "email_taken":
      return errorResponse(409, "email_taken", "That email address is already in use.", undefined, {
        email: "That email address is already in use.",
      });
    case "handle_taken":
      return errorResponse(409, "handle_taken", "That handle is already in use.", undefined, {
        handle: "That handle is already in use.",
      });
  }
}
