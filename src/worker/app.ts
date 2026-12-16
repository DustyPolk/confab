import type { Env } from "./env";
import { errorResponse } from "./http";
import { handleAdminInviteItem, handleAdminInvites } from "./routes/admin-invites";
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMe,
  handleChangePassword,
} from "./routes/auth";
import { handleHealth } from "./routes/health";
import { handleInviteAccept, handleInviteInspect } from "./routes/invites";
import { handleSetup } from "./routes/setup";
import { handleStaticAsset } from "./static-assets";

const ALLOWED_HEALTH_METHODS = "GET";

async function handleApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
): Promise<Response> {
  if (pathname === "/api/health") {
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Method not allowed", {
        allow: ALLOWED_HEALTH_METHODS,
      });
    }
    return handleHealth(ctx);
  }

  if (pathname === "/api/setup") {
    return handleSetup(request, env, ctx);
  }

  if (pathname === "/api/auth/me") {
    return handleAuthMe(request, env, ctx);
  }

  if (pathname === "/api/auth/me/password") {
    return handleChangePassword(request, env, ctx);
  }

  if (pathname === "/api/auth/login") {
    return handleAuthLogin(request, env, ctx);
  }

  if (pathname === "/api/auth/logout") {
    return handleAuthLogout(request, env, ctx);
  }

  if (pathname === "/api/invites/inspect") {
    return handleInviteInspect(request, env, ctx);
  }

  if (pathname === "/api/invites/accept") {
    return handleInviteAccept(request, env, ctx);
  }

  if (pathname === "/api/admin/invites") {
    return handleAdminInvites(request, env, ctx);
  }

  if (pathname.startsWith("/api/admin/invites/")) {
    const encodedInviteId = pathname.slice("/api/admin/invites/".length);
    if (encodedInviteId.length === 0 || encodedInviteId.includes("/")) {
      return errorResponse(404, "not_found", "Not found");
    }
    let inviteId: string;
    try {
      inviteId = decodeURIComponent(encodedInviteId);
    } catch {
      return errorResponse(404, "not_found", "Not found");
    }
    if (inviteId.length === 0 || inviteId.includes("/")) {
      return errorResponse(404, "not_found", "Not found");
    }
    return handleAdminInviteItem(request, env, ctx, inviteId);
  }

  return errorResponse(404, "not_found", "Not found");
}

/**
 * Worker entry routing. In the production-style config, workerd runs the
 * Worker first for /api, /api/*, /ws, /ws/*, and /assets/*; everything else is
 * served from the built SPA with single-page-application fallback.
 */
export async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return handleApi(request, env, ctx, pathname);
  }

  if (pathname === "/ws") {
    // The server-push event stream lands in ticket 10; until then /ws stays on
    // the Worker so it never falls through to SPA HTML.
    return errorResponse(501, "not_implemented", "WebSocket endpoint is not implemented yet");
  }

  if (pathname.startsWith("/ws/")) {
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname.startsWith("/assets/")) {
    return handleStaticAsset(request, env);
  }

  if (env.ASSETS !== undefined) {
    return env.ASSETS.fetch(request);
  }

  return errorResponse(404, "not_found", "Not found");
}
