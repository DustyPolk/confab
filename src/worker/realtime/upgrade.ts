/**
 * Shared pre-upgrade checks for `/ws`, run by the Worker edge and re-checked by
 * the Workspace DO before it accepts a WebSocket. The endpoint requires GET, a
 * WebSocket upgrade, and an Origin exactly matching the configured APP_URL; no
 * CORS headers are ever added, and session authentication happens separately.
 */
import type { Env } from "../env";
import { rejectDisallowedOrigin } from "../auth/origin";
import { errorResponse } from "../http";
import { isWebSocketUpgradeRequest } from "../../shared/realtime";

/**
 * Validates the HTTP shape and Origin of a `/ws` request. Returns a structured
 * 405/426/403 response when the request must be rejected before any upgrade, or
 * null when the upgrade may proceed to session validation.
 */
export function validateRealtimeUpgradeRequest(request: Request, env: Env): Response | null {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", { allow: "GET" });
  }
  if (!isWebSocketUpgradeRequest(request.headers)) {
    return errorResponse(426, "upgrade_required", "WebSocket upgrade required.");
  }
  return rejectDisallowedOrigin(request, env);
}
