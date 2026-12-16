import type { SessionIdentity } from "../domain/auth";
import { errorResponse } from "../http";
import { authenticateRequest, type AuthenticatedRequest } from "./request";

export type AdminAuthenticationOutcome =
  | { ok: true; auth: AuthenticatedRequest }
  | { ok: false; response: Response };

/** Whether an active identity may use Admin-only endpoints. */
export function isAdminIdentity(identity: SessionIdentity): boolean {
  return identity.membership.role === "admin";
}

/**
 * Authenticates an Admin-only request. Unauthenticated requests receive the
 * standard 401; authenticated non-Admins receive 403 before any Admin data is
 * read or mutated. The Workspace DO re-checks Admin authority inside each
 * Admin transaction, so role changes take effect immediately.
 */
export async function authenticateAdminRequest(
  request: Request,
  ctx: ExecutionContext,
): Promise<AdminAuthenticationOutcome> {
  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication;
  }
  if (!isAdminIdentity(authentication.auth.identity)) {
    return {
      ok: false,
      response: errorResponse(403, "forbidden", "Admin access is required."),
    };
  }
  return authentication;
}
