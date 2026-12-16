import type { SessionIdentity } from "../domain/auth";
import { WORKSPACE_INSTANCE_NAME } from "../env";
import { errorResponse } from "../http";
import { hashSessionToken } from "../security/tokens";
import { readSessionToken } from "./session";

export interface AuthenticatedRequest {
  identity: SessionIdentity;
  /** Raw opaque session token from the cookie; used to re-issue the rolling cookie. */
  sessionToken: string;
  /** Server-side session record id backing the cookie; used for logout and session retention. */
  sessionId: string;
}

export type AuthenticationOutcome =
  | { ok: true; auth: AuthenticatedRequest }
  | { ok: false; response: Response };

export function unauthenticatedResponse(): Response {
  return errorResponse(401, "unauthenticated", "Sign in to continue.");
}

/**
 * Authenticates a request from its session cookie. Missing, malformed, expired,
 * revoked, or deactivated sessions all receive the same 401 response so nothing
 * about account or session state leaks. Protected routes call this before
 * reading or mutating Workspace data; future mutations must additionally
 * enforce the same-origin guard.
 */
export async function authenticateRequest(
  request: Request,
  ctx: ExecutionContext,
): Promise<AuthenticationOutcome> {
  const sessionToken = readSessionToken(request);
  if (sessionToken === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  const tokenHash = await hashSessionToken(sessionToken);
  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const session = await workspace.authenticateSession({ tokenHash });
  if (session === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  return {
    ok: true,
    auth: { identity: session.identity, sessionToken, sessionId: session.sessionId },
  };
}
