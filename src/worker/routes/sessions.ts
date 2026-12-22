/**
 * Where the signed-in Member is signed in, and ending any of those sessions.
 */
import type { EndSessionResponse, SignedInDevicesResponse } from "../../shared/api";
import { buildClearSessionCookie } from "../auth/session";
import { resolveCookieSecure } from "../config";
import {
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  unauthenticatedResponse,
  type ApiAuthContext,
} from "../http";

/** GET /api/auth/sessions — the signed-in Member's own live sessions. */
export async function handleSessionsList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listOwnSessions({
    userId: auth.identity.user.id,
    sessionId: auth.sessionId,
  });
  if (result.status !== "ok") {
    return unauthenticatedResponse();
  }
  const body: SignedInDevicesResponse = { sessions: result.sessions };
  return jsonResponse(body);
}

/**
 * DELETE /api/auth/sessions/:sessionId — ends one of the signed-in Member's own
 * sessions. Ending the current one also clears its cookie, like signing out.
 */
export async function handleSessionEnd({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly sessionId: string }>): Promise<Response> {
  const result = await workspace.endOwnSession({
    userId: auth.identity.user.id,
    sessionId: auth.sessionId,
    targetSessionId: params.sessionId,
  });
  switch (result.status) {
    case "ended": {
      const body: EndSessionResponse = { ended: true };
      return jsonResponse(
        body,
        params.sessionId === auth.sessionId
          ? {
              headers: {
                "set-cookie": buildClearSessionCookie({ secure: resolveCookieSecure(env) }),
              },
            }
          : {},
      );
    }
    case "not_found":
      return errorResponse(404, "session_not_found", "That device is not signed in.");
    case "unauthenticated":
      return unauthenticatedResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many devices signed out. Try again later.",
      );
  }
}
