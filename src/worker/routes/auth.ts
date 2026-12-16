import { resolveCookieSecure } from "../config";
import type { Env } from "../env";
import { errorResponse, jsonResponse } from "../http";
import { toAuthSessionResponse } from "../auth/presentation";
import { authenticateRequest } from "../auth/request";
import { buildSessionCookie } from "../auth/session";

const ALLOWED_AUTH_ME_METHODS = "GET";

/**
 * GET /api/auth/me — returns the signed-in User, Membership, Workspace, the
 * joined #general Channel, and effective capabilities, and re-issues the
 * rolling 30-day session cookie. Requires an active session cookie.
 */
export async function handleAuthMe(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
