/**
 * Workspace reads and renames against the Workspace DO database. Callers run
 * these inside a DO transaction so Admin re-checks and throttling serialize
 * with other mutations.
 */
import type { WorkspaceSummary } from "../../shared/api";
import { isActiveAdmin } from "./auth";
import { adminWorkspaceRateLimitBucket, consumeRateLimit } from "./rate-limit";

type WorkspaceRow = {
  id: string;
  name: string;
  created_at: string;
};

function toWorkspaceSummary(row: WorkspaceRow): WorkspaceSummary {
  return { id: row.id, name: row.name, createdAt: row.created_at };
}

export type ReadWorkspaceResult =
  | { status: "ok"; workspace: WorkspaceSummary }
  | { status: "unavailable" };

/** Reads the singleton Workspace; unavailable only before first-run setup. */
export function readWorkspace(sql: SqlStorage): ReadWorkspaceResult {
  const row = sql
    .exec<WorkspaceRow>("SELECT id, name, created_at FROM workspace WHERE singleton = 1")
    .toArray()[0];
  if (row === undefined) {
    return { status: "unavailable" };
  }
  return { status: "ok", workspace: toWorkspaceSummary(row) };
}

export interface RenameWorkspaceInput {
  actingUserId: string;
  name: string;
  maxAttempts: number;
  windowSeconds: number;
}

export type RenameWorkspaceResult =
  | { status: "updated"; workspace: WorkspaceSummary }
  | { status: "forbidden" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "unavailable" };

/**
 * Renames the singleton Workspace for an active Admin. Admin authority is
 * re-checked inside the transaction. Every accepted rename consumes a
 * per-Admin throttling attempt (the window is not cleared on success) so rapid
 * repeated renames are bounded, while rejected origins and validation errors
 * consume nothing.
 */
export function renameWorkspace(
  sql: SqlStorage,
  input: RenameWorkspaceInput,
  nowMs: number = Date.now(),
): RenameWorkspaceResult {
  if (!isActiveAdmin(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }

  const rate = consumeRateLimit(
    sql,
    {
      bucket: adminWorkspaceRateLimitBucket(input.actingUserId),
      maxAttempts: input.maxAttempts,
      windowSeconds: input.windowSeconds,
    },
    nowMs,
  );
  if (!rate.allowed) {
    return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  }

  const current = readWorkspace(sql);
  if (current.status === "unavailable") {
    return { status: "unavailable" };
  }
  if (current.workspace.name !== input.name) {
    sql.exec(
      "UPDATE workspace SET name = ?, updated_at = ? WHERE singleton = 1",
      input.name,
      new Date(nowMs).toISOString(),
    );
  }
  const updated = readWorkspace(sql);
  if (updated.status === "unavailable") {
    return { status: "unavailable" };
  }
  return { status: "updated", workspace: updated.workspace };
}
