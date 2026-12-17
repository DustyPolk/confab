import { resolveAdminWorkspaceRateLimit } from "../config";
import type { Env } from "../env";
import {
  adminRequiredResponse,
  jsonResponse,
  notFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  withAdmin,
  withAuth,
} from "../http";
import { validateWorkspaceUpdateInput } from "../../shared/validation";
import type {
  MemberDirectoryResponse,
  UpdateWorkspaceResponse,
  WorkspaceResponse,
} from "../../shared/api";

/** GET /api/workspace — returns Workspace metadata for any active Member. */
export function handleWorkspaceGet(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, ({ auth }) => {
    const body: WorkspaceResponse = { workspace: auth.identity.workspace };
    return jsonResponse(body);
  });
}

/** PATCH /api/workspace — renames the Workspace for an active Admin. */
export function handleWorkspacePatch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAdmin(request, ctx, async ({ auth, workspace }) => {
    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateWorkspaceUpdateInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const limits = resolveAdminWorkspaceRateLimit(env);
    const result = await workspace.renameWorkspace({
      actingUserId: auth.identity.user.id,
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
        return rateLimitedResponse(
          result.retryAfterSeconds,
          "Too many Workspace changes. Try again later.",
        );
      case "unavailable":
        return notFoundResponse("Workspace not found.");
    }
  });
}

/**
 * GET /api/members — active Members only, for pickers: ID, Handle, display
 * name, and derived Avatar, never emails.
 */
export function handleMembersList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ workspace }) => {
    const members = await workspace.listMemberDirectory();
    const body: MemberDirectoryResponse = { members };
    return jsonResponse(body);
  });
}
