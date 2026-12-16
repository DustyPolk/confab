import { authenticateAdminRequest } from "../auth/admin";
import { rejectDisallowedOrigin } from "../auth/origin";
import { authenticateRequest } from "../auth/request";
import { resolveAdminWorkspaceRateLimit } from "../config";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
import { validateWorkspaceUpdateInput } from "../../shared/validation";
import type {
  MemberDirectoryResponse,
  UpdateWorkspaceResponse,
  WorkspaceResponse,
} from "../../shared/api";

const ALLOWED_WORKSPACE_METHODS = "GET, PATCH";
const ALLOWED_MEMBERS_METHODS = "GET";

function adminRequiredResponse(): Response {
  return errorResponse(403, "forbidden", "Admin access is required.");
}

/**
 * /api/workspace — GET returns the Workspace name and basic metadata to any
 * active Member (from the freshly authenticated identity). PATCH renames the
 * Workspace for an active Admin only: Origin → auth → parse/validate →
 * per-Admin throttle → DO transaction. The response is the updated Workspace
 * summary; the new name is persisted and reflected in every subsequent
 * session read.
 */
export async function handleWorkspace(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method === "GET") {
    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }
    const body: WorkspaceResponse = { workspace: authentication.auth.identity.workspace };
    return jsonResponse(body);
  }

  if (request.method === "PATCH") {
    const originRejection = rejectDisallowedOrigin(request, env);
    if (originRejection !== null) {
      return originRejection;
    }

    const authentication = await authenticateAdminRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }

    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateWorkspaceUpdateInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const limits = resolveAdminWorkspaceRateLimit(env);
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.renameWorkspace({
      actingUserId: authentication.auth.identity.user.id,
      name: validation.values.name,
      maxAttempts: limits.maxAttempts,
      windowSeconds: limits.windowSeconds,
    });

    switch (result.status) {
      case "updated": {
        const responseBody: UpdateWorkspaceResponse = { workspace: result.workspace };
        return jsonResponse(responseBody);
      }
      case "forbidden":
        return adminRequiredResponse();
      case "rate_limited":
        return errorResponse(
          429,
          "rate_limited",
          "Too many Workspace changes. Try again later.",
          { "retry-after": String(result.retryAfterSeconds) },
        );
      case "unavailable":
        return errorResponse(404, "not_found", "Workspace not found.");
    }
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_WORKSPACE_METHODS,
  });
}

/**
 * GET /api/members — active Members only, for pickers: ID, Handle, display
 * name, and derived Avatar, never emails. Requires an active session; the
 * response carries no email, role, status, or timestamp fields at all.
 */
export async function handleMembers(
  request: Request,
  _env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_MEMBERS_METHODS,
    });
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const members = await workspace.listMemberDirectory();
  const body: MemberDirectoryResponse = { members };
  return jsonResponse(body);
}
