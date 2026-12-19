/**
 * Deployment liveness (`/api/health`) and realtime WebSocket (`/ws`) routes.
 */
import { readSessionToken } from "../auth/session";
import { resolveCookieSecure } from "../config";
import type { Env } from "../env";
import {
  getWorkspace,
  jsonResponse,
  unauthenticatedResponse,
  type ApiPublicContext,
} from "../http";
import { logHealthCheckFailure } from "../logging";
import { validateRealtimeUpgradeRequest } from "../realtime/upgrade";

export interface HealthResponseBody {
  status: "ok" | "error";
  checks: {
    worker: "ok" | "error";
    workspace: "ok" | "error";
    storage: "ok" | "error";
    files: "ok" | "error";
  };
}

/**
 * GET /api/health — public liveness endpoint. Reports whether the Worker is
 * executing, the Workspace DO answers, its SQLite store is readable and
 * migrated, and the local R2 `FILES` binding answers a minimal non-mutating
 * `head` probe. The deployment is healthy only when all four checks pass; any
 * failure returns a structured 503 with the failing check marked `error`. The
 * response never includes error details, configuration, or paths.
 */
export async function handleHealth({ ctx }: ApiPublicContext): Promise<Response> {
  const checks: HealthResponseBody["checks"] = {
    worker: "ok",
    workspace: "error",
    storage: "error",
    files: "error",
  };

  try {
    const workspace = getWorkspace(ctx);
    const result = await workspace.health();
    checks.workspace = result.workspace ? "ok" : "error";
    checks.storage = result.storage ? "ok" : "error";
    checks.files = result.files ? "ok" : "error";
  } catch (error) {
    logHealthCheckFailure(error, "workspace");
  }

  const healthy =
    checks.workspace === "ok" && checks.storage === "ok" && checks.files === "ok";
  const body: HealthResponseBody = {
    status: healthy ? "ok" : "error",
    checks,
  };
  return jsonResponse(body, { status: healthy ? 200 : 503 });
}

/**
 * GET /ws — authenticated server-push WebSocket stream.
 *
 * Validates HTTP method, `Upgrade: websocket`, exact `Origin`, and session
 * cookie presence at the Worker edge without calling `authenticateSession`
 * first, then delegates the single authoritative session verification, upgrade
 * rate limiting, and hibernatable WebSocket acceptance to the Workspace DO.
 */
export async function handleRealtime(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const rejection = validateRealtimeUpgradeRequest(request, env);
  if (rejection !== null) {
    return rejection;
  }
  if (readSessionToken(request, { secure: resolveCookieSecure(env) }) === null) {
    return unauthenticatedResponse();
  }
  return getWorkspace(ctx).fetch(request);
}
