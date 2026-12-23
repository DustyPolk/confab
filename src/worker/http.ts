import type { ApiErrorBody } from "../shared/api";
import { readSessionDevice } from "./auth/device";
import { readSessionToken } from "./auth/session";
import { resolveCookieSecure } from "./config";
import type { SessionIdentity } from "./domain/auth";
import { WORKSPACE_INSTANCE_NAME, type Env } from "./env";
import {
  MAX_JSON_BODY_BYTES,
  MAX_MESSAGE_JSON_BODY_BYTES,
  parseContentLengthHeader,
  readBoundedBytes,
  readBoundedJsonObject,
  type ParseContentLengthResult,
  type ReadBoundedBytesResult,
} from "./http-body";
import {
  BASELINE_SECURITY_HEADERS,
  SANDBOX_CONTENT_SECURITY_POLICY,
  SVG_SANDBOX_CONTENT_SECURITY_POLICY,
  applyBaselineSecurityHeaders,
  applyHttpSecurityHeaders,
  buildSpaContentSecurityPolicy,
} from "./http-security";
import {
  decodePathSegment,
  errorResponse,
  isSafeHttpMethod,
  jsonResponse,
  methodNotAllowedResponse,
  notFoundResponse,
  rejectDisallowedOrigin,
  type AuthOutcome,
  type AuthenticatedRouteContext,
  type BotAuth,
  type HttpMethod,
  type JsonResponseOptions,
  type PublicRouteContext,
} from "./router";
import { hashBotKey, hashSessionToken } from "./security/tokens";
import type { Workspace } from "./workspace";

export type {
  ApiErrorBody,
  HttpMethod,
  JsonResponseOptions,
  ParseContentLengthResult,
  ReadBoundedBytesResult,
};
export {
  BASELINE_SECURITY_HEADERS,
  MAX_JSON_BODY_BYTES,
  MAX_MESSAGE_JSON_BODY_BYTES,
  SANDBOX_CONTENT_SECURITY_POLICY,
  SVG_SANDBOX_CONTENT_SECURITY_POLICY,
  applyBaselineSecurityHeaders,
  applyHttpSecurityHeaders,
  buildSpaContentSecurityPolicy,
  decodePathSegment,
  errorResponse,
  isSafeHttpMethod,
  jsonResponse,
  methodNotAllowedResponse,
  notFoundResponse,
  parseContentLengthHeader,
  readBoundedBytes,
  rejectDisallowedOrigin,
};

export interface AuthenticatedRequest {
  identity: SessionIdentity;
  /** Raw opaque session token from the cookie; used to re-issue the rolling cookie. */
  sessionToken: string;
  /** When the session began, which bounds how long its cookie may last. */
  sessionCreatedAt: string;
  /** Server-side session record id backing the cookie; used for logout and session retention. */
  sessionId: string;
  /** Whether this request rolled the server-side session expiry forward. */
  rolled: boolean;
}

export type AuthenticationOutcome =
  | { ok: true; auth: AuthenticatedRequest }
  | { ok: false; response: Response };

export interface AuthContext {
  readonly auth: AuthenticatedRequest;
  readonly workspace: DurableObjectStub<Workspace>;
}

export type ApiPublicContext<
  TParams extends Readonly<Record<string, string>> = Readonly<Record<never, never>>,
> = PublicRouteContext<Env, ExecutionContext, TParams>;

export type ApiAuthContext<
  TParams extends Readonly<Record<string, string>> = Readonly<Record<never, never>>,
> = AuthenticatedRouteContext<Env, ExecutionContext, AuthContext, TParams>;

/** What a bot's program sends requests with. */
export type ApiBotContext<
  TParams extends Readonly<Record<string, string>> = Readonly<Record<never, never>>,
> = AuthenticatedRouteContext<Env, ExecutionContext, BotAuth, TParams>;

/** The same for a key that is missing, malformed, unknown, or ended. */
export function botKeyInvalidResponse(): Response {
  return errorResponse(401, "bot_key_invalid", "That bot key is not valid.");
}

/** Reads a bot's key from `Authorization`, and nothing else from the request. */
export async function authenticateBotContext(request: Request): Promise<AuthOutcome<BotAuth>> {
  const key = /^bearer +(bot_[\w-]{43})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  return key === undefined
    ? { ok: false, response: botKeyInvalidResponse() }
    : { ok: true, context: { botKeyHash: await hashBotKey(key) } };
}

/** 422 response carrying per-field validation messages. */
export function validationErrorResponse(
  fields: Record<string, string>,
  message = "Please correct the highlighted fields.",
): Response {
  return errorResponse(422, "validation_failed", message, undefined, fields);
}

export function unauthenticatedResponse(): Response {
  return errorResponse(401, "unauthenticated", "Sign in to continue.");
}

export function activeMembershipRequiredResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

export function adminRequiredResponse(): Response {
  return errorResponse(403, "forbidden", "Admin access is required.");
}

export function channelNotFoundResponse(): Response {
  return errorResponse(404, "channel_not_found", "Channel not found.");
}

export function channelMemberRequiredResponse(): Response {
  return errorResponse(
    403,
    "channel_member_required",
    "You must be a member of this Channel to do that.",
  );
}

export function memberNotFoundResponse(): Response {
  return errorResponse(404, "member_not_found", "Member not found.");
}

export function threadNotFoundResponse(): Response {
  return errorResponse(404, "thread_not_found", "Thread not found.");
}

export function messageNotFoundResponse(): Response {
  return errorResponse(404, "message_not_found", "Message not found.");
}

export function clientMessageIdConflictResponse(): Response {
  return errorResponse(
    409,
    "client_message_id_conflict",
    "This client message ID was already used for a different Message.",
  );
}

export function rateLimitedResponse(retryAfterSeconds: number, message: string): Response {
  return errorResponse(429, "rate_limited", message, {
    "retry-after": String(retryAfterSeconds),
  });
}

export function emailTakenResponse(
  message = "That email address is already in use.",
): Response {
  return errorResponse(409, "email_taken", message, undefined, { email: message });
}

export function handleTakenResponse(): Response {
  const message = "That handle is already in use.";
  return errorResponse(409, "handle_taken", message, undefined, { handle: message });
}

/** For a change to an archived Channel. Only someone who may read the Channel gets it. */
export function channelArchivedResponse(): Response {
  return errorResponse(
    409,
    "channel_archived",
    "This Channel is archived. Restore it to make changes.",
  );
}

/**
 * Canonical Conversation-scoped access error mapper shared across Channel,
 * Message list/send, Thread, and Read-position routes.
 */
export function conversationAccessErrorResponse(
  status: "forbidden" | "not_found" | "member_required" | "archived",
): Response {
  switch (status) {
    case "archived":
      return channelArchivedResponse();
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "member_required":
      return channelMemberRequiredResponse();
  }
}

/**
 * Maps Message-scoped and Reaction-scoped access failures to canonical HTTP
 * errors. Both nonexistent Message IDs (`message_not_found`) and Messages inside
 * inaccessible private Channels or DMs (`not_found`) map to the same
 * byte-identical `404 message_not_found` response so outsiders and non-member
 * Admins cannot probe Message existence across ADR-0003's privacy boundary.
 */
export function messageAccessErrorResponse(
  status: "forbidden" | "not_found" | "member_required" | "message_not_found" | "archived",
): Response {
  switch (status) {
    case "archived":
      return channelArchivedResponse();
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
    case "message_not_found":
      return messageNotFoundResponse();
    case "member_required":
      return channelMemberRequiredResponse();
  }
}

/** Resolves the singleton Workspace Durable Object stub for this deployment. */
export function getWorkspace(ctx: ExecutionContext): DurableObjectStub<Workspace> {
  return ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
}

/** Whether an active identity may use Admin-only endpoints. */
export function isAdminIdentity(identity: SessionIdentity): boolean {
  return identity.membership.role === "admin";
}

/**
 * Authenticates a request from its session cookie. Missing, malformed, expired,
 * revoked, or deactivated sessions all receive the same 401 response so nothing
 * about account or session state leaks.
 */
export async function authenticateRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<AuthenticationOutcome> {
  const sessionToken = readSessionToken(request, { secure: resolveCookieSecure(env) });
  if (sessionToken === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  const tokenHash = await hashSessionToken(sessionToken);
  const workspace = getWorkspace(ctx);
  const session = await workspace.authenticateSession({
    tokenHash,
    device: readSessionDevice(request),
  });
  if (session === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  return {
    ok: true,
    auth: {
      identity: session.identity,
      sessionToken,
      sessionCreatedAt: session.sessionCreatedAt,
      sessionId: session.sessionId,
      rolled: session.rolled,
    },
  };
}

/**
 * Authenticates an Admin-only request. Unauthenticated requests receive the
 * standard 401; authenticated non-Admins receive 403 before any Admin data is
 * read or mutated. The Workspace DO re-checks Admin authority inside each
 * Admin transaction, so role changes take effect immediately.
 */
export async function authenticateAdminRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<AuthenticationOutcome> {
  const authentication = await authenticateRequest(request, env, ctx);
  if (!authentication.ok) {
    return authentication;
  }
  if (!isAdminIdentity(authentication.auth.identity)) {
    return { ok: false, response: adminRequiredResponse() };
  }
  return authentication;
}

/** Router auth adapter for `member`-gated API endpoints. */
export async function authenticateMemberContext(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<AuthOutcome<AuthContext>> {
  const authentication = await authenticateRequest(request, env, ctx);
  if (!authentication.ok) {
    return authentication;
  }
  return {
    ok: true,
    context: { auth: authentication.auth, workspace: getWorkspace(ctx) },
  };
}

/** Router auth adapter for `admin`-gated API endpoints. */
export async function authenticateAdminContext(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<AuthOutcome<AuthContext>> {
  const authentication = await authenticateAdminRequest(request, env, ctx);
  if (!authentication.ok) {
    return authentication;
  }
  return {
    ok: true,
    context: { auth: authentication.auth, workspace: getWorkspace(ctx) },
  };
}

export type JsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response };

/**
 * Reads a bounded JSON object body. Rejects oversized payloads with 413 and
 * malformed, truncated, or non-object JSON with 400 before any endpoint logic
 * runs. With `allowEmpty`, an empty body (for example a read-position POST that
 * advances to the newest Message without naming a sequence) is treated as `{}`.
 */
export async function readJsonObject(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
  options: { allowEmpty?: boolean; allowForm?: boolean } = {},
): Promise<JsonObjectResult> {
  const result = await readBoundedJsonObject(request, maxBytes, options);
  if (!result.ok) {
    return {
      ok: false,
      response: errorResponse(result.status, result.code, result.message),
    };
  }
  return result;
}
