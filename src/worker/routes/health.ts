import { WORKSPACE_INSTANCE_NAME } from "../env";
import { jsonResponse } from "../http";
import { logHealthCheckFailure } from "../logging";

export interface HealthResponseBody {
  status: "ok" | "error";
  checks: {
    worker: "ok" | "error";
    workspace: "ok" | "error";
    storage: "ok" | "error";
  };
}

/**
 * Public liveness endpoint. Reports whether the Worker is executing, the
 * Workspace DO answers, and its SQLite store is readable and migrated. The
 * established health contract intentionally stays Worker/DO/SQLite-only:
 * Attachment R2 availability is surfaced by upload/download responses and by
 * the Workspace DO's retried maintenance alarm rather than a health probe, so
 * Caddy health checks do not depend on object storage latency. The response
 * never includes error details, configuration, or paths.
 */
export async function handleHealth(ctx: ExecutionContext): Promise<Response> {
  const checks: HealthResponseBody["checks"] = {
    worker: "ok",
    workspace: "error",
    storage: "error",
  };

  try {
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.health();
    checks.workspace = result.workspace ? "ok" : "error";
    checks.storage = result.storage ? "ok" : "error";
  } catch (error) {
    logHealthCheckFailure(error, "workspace");
  }

  const healthy = checks.workspace === "ok" && checks.storage === "ok";
  const body: HealthResponseBody = {
    status: healthy ? "ok" : "error",
    checks,
  };
  return jsonResponse(body, { status: healthy ? 200 : 503 });
}
