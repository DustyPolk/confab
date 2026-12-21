/**
 * The host's backup status: the internal route the backup script posts to,
 * and the Admin's read of the last post.
 */
import type { BackupStatusResponse } from "../../shared/api";
import { STATUS_MAX_BYTES, parseStatusValue, type BackupStatus } from "../../shared/backup-status";
import { TRUSTED_CLIENT_IP_HEADER, resolveBackupStatusTokenHash, resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  adminRequiredResponse,
  getWorkspace,
  jsonResponse,
  notFoundResponse,
  readBoundedBytes,
  type ApiAuthContext,
} from "../http";
import { constantTimeEqualStrings, sha256Hex } from "../security/tokens";

/** Posted to over the private network only; Caddy answers 404 for everything under /api/internal/. */
export const BACKUP_STATUS_POST_PATH = "/api/internal/backup-status";

const BEARER_PATTERN = /^Bearer ([\x21-\x7e]{1,512})$/;

async function readStatusBody(request: Request): Promise<BackupStatus | null> {
  const read = await readBoundedBytes(request, STATUS_MAX_BYTES);
  if (read.status !== "ok") {
    return null;
  }
  try {
    return parseStatusValue(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(read.bytes)));
  } catch {
    return null;
  }
}

/**
 * POST /api/internal/backup-status. It is not in the route table: every
 * refusal, whatever the method, must be the 404 an unknown route gives, so
 * the table's 405 and Origin check would reveal it. The request must hold the
 * token and must not have come through Caddy, which puts X-Confab-Client-Ip on
 * everything it forwards. Only a request with the token is counted against
 * the throttle, so no one else can use up the reporter's allowance.
 */
export async function handleBackupStatusPost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const tokenHash = resolveBackupStatusTokenHash(env);
  if (tokenHash === null || request.method !== "POST" || request.headers.has(TRUSTED_CLIENT_IP_HEADER)) {
    return notFoundResponse();
  }
  const token = BEARER_PATTERN.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token === undefined || !constantTimeEqualStrings(await sha256Hex(token), tokenHash)) {
    return notFoundResponse();
  }
  const workspace = getWorkspace(ctx);
  if (!(await workspace.throttleBackupStatusPost(resolveRateLimit(env, "backupStatus")))) {
    return notFoundResponse();
  }
  const status = await readStatusBody(request);
  if (status === null) {
    return notFoundResponse();
  }
  await workspace.storeBackupStatus(status);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * GET /api/admin/backup-status — the last status the host posted, and the
 * server's time to measure its age from. With no token hash nothing can post,
 * so a stored report could only mislead: it is not shown.
 */
export async function handleAdminBackupStatus({ auth, env, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.getBackupReport({ actingUserId: auth.identity.user.id });
  if (result.status === "forbidden") {
    return adminRequiredResponse();
  }
  const body: BackupStatusResponse = { report: resolveBackupStatusTokenHash(env) === null ? null : result.report, now: new Date().toISOString() };
  return jsonResponse(body);
}
