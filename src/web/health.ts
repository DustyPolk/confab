export type HealthCheckStatus = "ok" | "error";

export interface HealthChecks {
  worker: HealthCheckStatus;
  workspace: HealthCheckStatus;
  storage: HealthCheckStatus;
}

export interface HealthResponse {
  status: "ok" | "error";
  checks: HealthChecks;
}

const CHECK_KEYS = ["worker", "workspace", "storage"] as const;

function isHealthResponse(value: unknown): value is HealthResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { status?: unknown; checks?: unknown };
  if (candidate.status !== "ok" && candidate.status !== "error") {
    return false;
  }
  if (typeof candidate.checks !== "object" || candidate.checks === null) {
    return false;
  }
  const checks = candidate.checks as Record<string, unknown>;
  return CHECK_KEYS.every((key) => checks[key] === "ok" || checks[key] === "error");
}

/** Fetches the public liveness endpoint; throws on non-2xx or malformed payloads. */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch("/api/health", {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal,
  });

  if (!response.ok) {
    throw new Error(`The health endpoint returned HTTP ${response.status}.`);
  }

  const payload: unknown = await response.json();
  if (!isHealthResponse(payload)) {
    throw new Error("The health endpoint returned an unexpected response.");
  }
  return payload;
}
