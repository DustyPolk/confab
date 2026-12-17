/**
 * Deployment liveness (`/api/health`) and realtime WebSocket (`/ws`) routes.
 */
import type { Env } from "../env";
import {
  authenticateMemberContext,
  getWorkspace,
  jsonResponse,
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
 * Rejects non-GET, non-upgrade, cross-origin, and unauthenticated requests with
 * structured JSON before any upgrade. An authenticated same-origin upgrade is
 * forwarded to the Workspace DO, which re-validates the session and accepts a
 * hibernatable WebSocket tagged with the User and session id.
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

  const authResult = await authenticateMemberContext(request, env, ctx);
  if (!authResult.ok) {
    return authResult.response;
  }
  return authResult.context.workspace.fetch(request);
}
