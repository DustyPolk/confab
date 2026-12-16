import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { validateRealtimeUpgradeRequest } from "../realtime/upgrade";

/**
 * GET /ws — authenticated server-push WebSocket stream.
 *
 * Rejects non-GET, non-upgrade, cross-origin, and unauthenticated requests with
 * structured JSON before any upgrade. An authenticated same-origin upgrade is
 * forwarded to the Workspace DO, which re-validates the session and accepts a
 * hibernatable WebSocket tagged with the User and session id. Mutations remain
 * on HTTP; the stream only pushes events for Conversations the connection's
 * User can currently access.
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

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  return workspace.fetch(request);
}
