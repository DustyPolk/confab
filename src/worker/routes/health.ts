import { WORKSPACE_INSTANCE_NAME } from "../env";
import { jsonResponse } from "../http";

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
 * Workspace DO answers, and its SQLite store is readable and migrated. Binding
 * checks (for example R2) are added here as bindings are introduced. The
 * response never includes error details, configuration, or paths.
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
    console.error(
      JSON.stringify({
        level: "error",
        msg: "health check failed",
        check: "workspace",
        error: error instanceof Error ? error.message : "unknown error",
      }),
    );
  }

  const healthy = checks.workspace === "ok" && checks.storage === "ok";
  const body: HealthResponseBody = {
    status: healthy ? "ok" : "error",
    checks,
  };
  return jsonResponse(body, { status: healthy ? 200 : 503 });
}
