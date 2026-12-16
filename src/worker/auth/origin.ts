import { isOriginAllowed } from "../config";
import type { Env } from "../env";
import { errorResponse } from "../http";

/**
 * Same-origin guard for state-changing requests. Returns a 403 response when
 * the Origin header is missing or does not match the configured APP_URL
 * origin; returns null when the request may proceed. No CORS headers are ever
 * added: the API is same-origin only.
 */
export function rejectDisallowedOrigin(request: Request, env: Env): Response | null {
  if (isOriginAllowed(request.headers.get("origin"), env)) {
    return null;
  }
  return errorResponse(
    403,
    "origin_not_allowed",
    "Requests must come from the configured application origin.",
  );
}
