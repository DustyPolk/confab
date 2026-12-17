import type { Env } from "../env";
import { withAuth } from "../http";
import { validateRealtimeUpgradeRequest } from "../realtime/upgrade";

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

  return withAuth(request, ctx, ({ workspace }) => workspace.fetch(request));
}
