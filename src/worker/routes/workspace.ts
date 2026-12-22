/**
 * First-run setup, Workspace metadata/settings, Member directory, and Admin
 * Member management routes.
 */
import type {
  AdminMemberListResponse,
  CancelPasswordResetResponse,
  CreatePasswordResetResponse,
  MemberDirectoryResponse,
  SendTestEmailResponse,
  SetupStatusResponse,
  UpdateMemberResponse,
  UpdateWorkspaceResponse,
  WorkspaceResponse,
} from "../../shared/api";
import {
  validateMemberUpdateInput,
  validateSetupInput,
  validateWorkspaceUpdateInput,
} from "../../shared/validation";
import { toAuthSessionResponse } from "../auth/presentation";
import { readSessionDevice } from "../auth/device";
import { buildSessionCookie, issueSessionToken } from "../auth/session";
import {
  resolveClientIpKey,
  resolveCookieSecure,
  resolveRateLimit,
  resolveResetUrl,
} from "../config";
import {
  activeMembershipRequiredResponse,
  adminRequiredResponse,
  emailTakenResponse,
  errorResponse,
  getWorkspace,
  handleTakenResponse,
  jsonResponse,
  memberNotFoundResponse,
  notFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
  type ApiPublicContext,
} from "../http";
import {
  ADMIN_SEND_DEADLINE_MS,
  buildAdminPasswordResetEmail,
  buildTestEmail,
  deliverEmail,
  isEmailEnabled,
} from "../mail";
import { hashPassword } from "../security/password";
import {
  generateId,
  generatePasswordResetToken,
  hashPasswordResetToken,
  hashSetupToken,
} from "../security/tokens";

function invalidSetupTokenResponse(): Response {
  return errorResponse(
    403,
    "invalid_setup_token",
    "The setup token is invalid or has expired. Check the latest startup logs for the current token.",
  );
}

function setupAlreadyCompletedResponse(): Response {
  return errorResponse(
    409,
    "setup_already_completed",
    "Setup has already been completed for this deployment. Sign in instead.",
  );
}

/**
 * GET /api/setup — reports whether first-run setup is still required and
 * whether email is on (so the sign-in page knows to offer "Forgot password?").
 * Never reveals the setup token, its hash, or any Workspace/user data.
 */
export async function handleSetupStatus({ env, ctx }: ApiPublicContext): Promise<Response> {
  const status = await getWorkspace(ctx).getSetupStatus();
  const body: SetupStatusResponse = { setupRequired: status.setupRequired, emailEnabled: isEmailEnabled(env) };
  return jsonResponse(body);
}

/**
 * POST /api/setup — token-gated first-run setup. Throttled by deployment
 * configuration; verifies the setup token before hashing the Admin password
 * or creating any state.
 */
export async function handleSetupComplete({
  request,
  env,
  ctx,
}: ApiPublicContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const raw = body.value;
  const validation = validateSetupInput(raw);
  const submittedToken = typeof raw.setupToken === "string" ? raw.setupToken.trim() : "";
  const tokenHash = submittedToken.length > 0 ? await hashSetupToken(submittedToken) : null;

  const limits = resolveRateLimit(env, "setup");
  const clientIp = resolveClientIpKey(request, env);
  const workspace = getWorkspace(ctx);
  const attempt = await workspace.beginSetupAttempt({
    tokenHash,
    clientIp,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  if (!attempt.setupRequired) {
    return setupAlreadyCompletedResponse();
  }

  if (!attempt.allowed) {
    return rateLimitedResponse(
      attempt.retryAfterSeconds,
      "Too many setup attempts. Try again later.",
    );
  }

  if (!validation.ok) {
    // A missing token is an input error; a present-but-wrong token is an
    // authentication error and takes precedence over other field errors.
    if (validation.fields.setupToken === undefined && !attempt.tokenValid) {
      return invalidSetupTokenResponse();
    }
    return validationErrorResponse(validation.fields);
  }

  if (!attempt.tokenValid || tokenHash === null) {
    return invalidSetupTokenResponse();
  }

  // Only now, after a valid token and valid input, do we spend time on the
  // password KDF and create any state. The DO transaction re-checks the token
  // and setup state atomically, so concurrent requests cannot both succeed.
  const passwordHash = await hashPassword(validation.values.password);
  const session = await issueSessionToken();
  const completion = await workspace.completeSetup({
    tokenHash,
    workspaceId: generateId("wsp"),
    workspaceName: validation.values.workspaceName,
    userId: generateId("usr"),
    email: validation.values.email,
    handle: validation.values.handle,
    displayName: validation.values.displayName,
    passwordHash,
    sessionId: generateId("ses"),
    sessionTokenHash: session.tokenHash,
    device: readSessionDevice(request),
    generalConversationId: generateId("cnv"),
  });

  switch (completion.status) {
    case "created":
      return jsonResponse(toAuthSessionResponse(completion.identity, env), {
        status: 201,
        headers: {
          "set-cookie": buildSessionCookie(session, {
            secure: resolveCookieSecure(env),
          }),
        },
      });
    case "already_completed":
      return setupAlreadyCompletedResponse();
    case "invalid_token":
      return invalidSetupTokenResponse();
    case "email_taken":
      return emailTakenResponse();
    case "handle_taken":
      return handleTakenResponse();
  }
}

/** GET /api/workspace — returns Workspace metadata for any active Member. */
export function handleWorkspaceGet({ auth }: ApiAuthContext): Response {
  const body: WorkspaceResponse = { workspace: auth.identity.workspace };
  return jsonResponse(body);
}

/** PATCH /api/workspace — renames the Workspace for an active Admin. */
export async function handleWorkspacePatch({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateWorkspaceUpdateInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolveRateLimit(env, "adminWorkspace");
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
}

/**
 * POST /api/admin/email/test — sends one fixed test message to the signed-in
 * Admin's own address, so an operator can prove the email settings. Takes no
 * input: the recipient is read from storage inside the Durable Object, never
 * from the request, so this cannot send anything to another address.
 */
export async function handleAdminEmailTest({
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  if (!isEmailEnabled(env)) {
    return errorResponse(409, "email_not_configured", "Email is not configured for this deployment.");
  }
  const limits = resolveRateLimit(env, "adminEmailTest");
  const authorization = await workspace.authorizeTestEmail({
    actingUserId: auth.identity.user.id,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (authorization.status) {
    case "forbidden":
      return adminRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(
        authorization.retryAfterSeconds,
        "Too many test emails. Try again later.",
      );
    case "ok": {
      const delivery = await deliverEmail(env, "test", () =>
        buildTestEmail({
          to: authorization.recipient,
          workspaceName: authorization.workspaceName,
          adminName: authorization.adminName,
        }),
        { deadlineMs: ADMIN_SEND_DEADLINE_MS },
      );
      const body: SendTestEmailResponse = { recipient: authorization.recipient, delivery };
      return jsonResponse(body);
    }
  }
}

/**
 * GET /api/members — active Members only, for pickers: ID, Handle, display
 * name, and derived Avatar, never emails.
 */
export async function handleMembersList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listMemberDirectory({
    actingUserId: auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return activeMembershipRequiredResponse();
  }
  const body: MemberDirectoryResponse = { members: result.members };
  return jsonResponse(body);
}

/**
 * GET /api/admin/members — lists every Member (active and deactivated) with
 * email, role, status, timestamps, derived Avatar, and latest password-reset
 * metadata. Admin-only; this is the only email-bearing member surface.
 */
export async function handleAdminMembersList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listAdminMembers({
    actingUserId: auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return adminRequiredResponse();
  }
  const body: AdminMemberListResponse = { members: result.members };
  return jsonResponse(body);
}

/**
 * PATCH /api/admin/members/:userId — changes a Membership's role and/or active
 * status. Enforces the last-active-Admin invariant, revokes all sessions (and
 * pending reset links) on deactivation inside the same DO transaction, and is
 * throttled per Admin by deployment configuration.
 */
export async function handleAdminMemberUpdate({
  request,
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly userId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateMemberUpdateInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolveRateLimit(env, "adminMember");
  const result = await workspace.updateMember({
    actingUserId: auth.identity.user.id,
    targetUserId: params.userId,
    role: validation.values.role,
    status: validation.values.status,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "updated": {
      const responseBody: UpdateMemberResponse = { member: result.member };
      return jsonResponse(responseBody);
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return memberNotFoundResponse();
    case "last_admin":
      return errorResponse(
        409,
        "last_admin",
        "At least one active Admin must remain in the Workspace.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many member changes. Try again later.",
      );
  }
}

/**
 * POST /api/admin/members/:userId/password-resets — creates a single-use 7-day
 * reset link for an active Member. With email on it goes only to the Member's
 * address and the Admin never sees it, even when the send fails (ADR-0013).
 * With email off the response is the only place the raw token appears: in the
 * URL fragment of `resetUrl`, built from APP_URL.
 */
export async function handleAdminMemberPasswordReset({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly userId: string }>): Promise<Response> {
  // Generate the raw token in the Worker and build the one-time link from
  // APP_URL before touching the DO: if links cannot be built, create nothing.
  const rawToken = generatePasswordResetToken();
  const resetUrl = resolveResetUrl(env, rawToken);
  if (resetUrl === null) {
    return errorResponse(
      500,
      "configuration_error",
      "Password reset links are not configured for this deployment.",
    );
  }
  const tokenHash = await hashPasswordResetToken(rawToken);

  const limits = resolveRateLimit(env, "adminMember");
  const result = await workspace.createPasswordReset({
    actingUserId: auth.identity.user.id,
    targetUserId: params.userId,
    resetId: generateId("pwr"),
    tokenHash,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "created": {
      const delivery = await deliverEmail(env, "admin_password_reset", () =>
        buildAdminPasswordResetEmail({
          to: result.recipient.email,
          workspaceName: auth.identity.workspace.name,
          memberName: result.recipient.displayName,
          adminName: auth.identity.user.displayName,
          resetUrl,
          expiresAt: result.reset.expiresAt,
        }),
        { deadlineMs: ADMIN_SEND_DEADLINE_MS },
      );
      const responseBody: CreatePasswordResetResponse = {
        reset: result.reset,
        resetUrl: isEmailEnabled(env) ? null : resetUrl,
        delivery,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return memberNotFoundResponse();
    case "member_deactivated":
      return errorResponse(
        409,
        "member_deactivated",
        "Deactivated Members cannot receive a password reset link. Reactivate the Member first.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many password reset requests. Try again later.",
      );
  }
}

/**
 * DELETE /api/admin/members/:userId/password-resets/:resetId — cancels a
 * pending reset link, so it stops working at once.
 */
export async function handleAdminMemberPasswordResetCancel({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly userId: string; readonly resetId: string }>): Promise<Response> {
  const limits = resolveRateLimit(env, "adminMember");
  const result = await workspace.cancelPasswordReset({
    actingUserId: auth.identity.user.id,
    targetUserId: params.userId,
    resetId: params.resetId,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });
  switch (result.status) {
    case "cancelled": {
      const responseBody: CancelPasswordResetResponse = { member: result.member };
      return jsonResponse(responseBody);
    }
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return errorResponse(404, "password_reset_not_found", "Password reset link not found.");
    case "not_pending":
      return errorResponse(
        409,
        "password_reset_not_pending",
        "Only pending password reset links can be cancelled.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many member changes. Try again later.",
      );
  }
}
