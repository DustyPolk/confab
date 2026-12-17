import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie, issueSessionToken } from "../auth/session";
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
import { validateSetupInput } from "../../shared/validation";
import { hashPassword } from "../security/password";
import { generateId, hashSetupToken } from "../security/tokens";

function invalidSetupTokenResponse(): Response {
  return errorResponse(
    403,
    "invalid_setup_token",
    "The setup token is invalid or has expired. Check the latest startup logs for the current token.",
  );
}

function setupAlreadyCompletedResponse(): Response {
  return errorResponse(
    409,
    "setup_already_completed",
    "Setup has already been completed for this deployment. Sign in instead.",
  );
}

/**
 * GET /api/setup — reports whether first-run setup is still required. Never
 * reveals the setup token, its hash, or any Workspace/user data.
 */
export async function handleSetupStatus(ctx: ExecutionContext): Promise<Response> {
  const status = await getWorkspace(ctx).getSetupStatus();
  return jsonResponse(status);
}

/**
 * POST /api/setup — token-gated first-run setup. Throttled by deployment
 * configuration; verifies the setup token before hashing the Admin password
 * or creating any state.
 */
export async function handleSetupComplete(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const raw = body.value;
  const validation = validateSetupInput(raw);
  const submittedToken = typeof raw.setupToken === "string" ? raw.setupToken.trim() : "";
  const tokenHash = submittedToken.length > 0 ? await hashSetupToken(submittedToken) : null;

  const limits = resolveRateLimit(env, "setup");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginSetupAttempt({
    tokenHash,
    clientIp,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  if (!attempt.setupRequired) {
    return setupAlreadyCompletedResponse();
  }

  if (!attempt.allowed) {
    return rateLimitedResponse(
      attempt.retryAfterSeconds,
      "Too many setup attempts. Try again later.",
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
      return setupAlreadyCompletedResponse();
    case "invalid_token":
      return invalidSetupTokenResponse();
    case "email_taken":
      return emailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
  }
}
