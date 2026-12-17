import { WORKSPACE_INSTANCE_NAME } from "../env";
import { jsonResponse } from "../http";
import { logHealthCheckFailure } from "../logging";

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
 * Public liveness endpoint. Reports whether the Worker is executing, the
 * Workspace DO answers, its SQLite store is readable and migrated, and the
 * local R2 `FILES` binding answers a minimal non-mutating `head` probe. The
 * deployment is healthy only when all four checks pass; any failure returns a
 * structured 503 with the failing check marked `error`. The response never
 * includes error details, configuration, or paths.
 */
export async function handleHealth(ctx: ExecutionContext): Promise<Response> {
  const checks: HealthResponseBody["checks"] = {
    worker: "ok",
    workspace: "error",
    storage: "error",
    files: "error",
  };

  try {
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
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
