import type { ApiErrorBody } from "../shared/api";
import { readSessionToken } from "./auth/session";
import { isOriginAllowed } from "./config";
import type { SessionIdentity } from "./domain/auth";
import { WORKSPACE_INSTANCE_NAME, type Env } from "./env";
import {
  MAX_JSON_BODY_BYTES,
  MAX_MESSAGE_JSON_BODY_BYTES,
  readBoundedBytes,
  readBoundedJsonObject,
  type ReadBoundedBytesResult,
} from "./http-body";
import { hashSessionToken } from "./security/tokens";
import type { Workspace } from "./workspace";

export type { ApiErrorBody, ReadBoundedBytesResult };
export { MAX_JSON_BODY_BYTES, MAX_MESSAGE_JSON_BODY_BYTES, readBoundedBytes };

export interface JsonResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  cacheControl?: string;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type MethodHandlers = Partial<
  Record<HttpMethod, () => Promise<Response> | Response>
>;

export interface AuthenticatedRequest {
  identity: SessionIdentity;
  /** Raw opaque session token from the cookie; used to re-issue the rolling cookie. */
  sessionToken: string;
  /** Server-side session record id backing the cookie; used for logout and session retention. */
  sessionId: string;
}

export type AuthenticationOutcome =
  | { ok: true; auth: AuthenticatedRequest }
  | { ok: false; response: Response };

export interface AuthContext {
  auth: AuthenticatedRequest;
  workspace: DurableObjectStub<Workspace>;
}

const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** Baseline browser defense-in-depth headers applied across Worker responses. */
export const BASELINE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

/** Strict SPA Content-Security-Policy matching Caddy production ingress. */
export const SPA_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

/** Applies baseline security headers without weakening stricter per-route headers such as Attachment sandbox CSP. */
export function applyBaselineSecurityHeaders(headers: Headers): void {
  headers.set("x-content-type-options", BASELINE_SECURITY_HEADERS["x-content-type-options"]);
  headers.set("x-frame-options", BASELINE_SECURITY_HEADERS["x-frame-options"]);
  headers.set("referrer-policy", BASELINE_SECURITY_HEADERS["referrer-policy"]);
}

/** JSON response for API endpoints; API responses are never cached by default. */
export function jsonResponse(body: unknown, options: JsonResponseOptions = {}): Response {
  const headers = new Headers(options.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", options.cacheControl ?? "no-store");
  applyBaselineSecurityHeaders(headers);
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers,
  });
}

/**
 * Structured API error shared by every endpoint:
 * `{ "error": { "code": "machine_code", "message": "Human readable message" } }`.
 */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
  fields?: Record<string, string>,
): Response {
  const body: ApiErrorBody = {
    error: fields === undefined ? { code, message } : { code, message, fields },
  };
  return jsonResponse(body, { status, headers });
}

/** 422 response carrying per-field validation messages. */
export function validationErrorResponse(
  fields: Record<string, string>,
  message = "Please correct the highlighted fields.",
): Response {
  return errorResponse(422, "validation_failed", message, undefined, fields);
}

export function methodNotAllowedResponse(allowed: readonly HttpMethod[]): Response {
  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: allowed.join(", "),
  });
}

export function notFoundResponse(message = "Not found"): Response {
  return errorResponse(404, "not_found", message);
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

/**
 * Canonical Conversation-scoped access error mapper shared across Channel,
 * Message list/send, Thread, and Read-position routes.
 */
export function conversationAccessErrorResponse(
  status: "forbidden" | "not_found" | "member_required",
): Response {
  switch (status) {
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
  status: "forbidden" | "not_found" | "member_required" | "message_not_found",
): Response {
  switch (status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
    case "message_not_found":
      return messageNotFoundResponse();
    case "member_required":
      return channelMemberRequiredResponse();
  }
}

/**
 * Decodes one URL path segment for an ID or token parameter: rejects empty
 * values, malformed percent-encoding, and decoded values containing `/`.
 */
export function decodePathSegment(segment: string | undefined): string | null {
  if (segment === undefined || segment.length === 0) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes("/")) {
    return null;
  }
  return decoded;
}

/** Whether an HTTP method is safe (read-only) and exempt from Origin CSRF checks. */
export function isSafeHttpMethod(method: string): boolean {
  return SAFE_HTTP_METHODS.has(method.toUpperCase());
}

/**
 * Same-origin guard for state-changing requests and WebSocket upgrades. Returns
 * a 403 response when the Origin header is missing or does not match the
 * configured APP_URL origin; returns null when the request may proceed. No CORS
 * headers are ever added: the API is same-origin only.
 */
export function rejectDisallowedOrigin(request: Request, env: Env): Response | null {
  if (isOriginAllowed(request.headers.get("origin"), env)) {
    return null;
  }
  return errorResponse(
    403,
    "origin_not_allowed",
    "Requests must come from the configured application origin.",
  );
}

function isHandledHttpMethod(
  method: string,
  handlers: MethodHandlers,
): method is HttpMethod {
  return Object.prototype.hasOwnProperty.call(handlers, method);
}

/**
 * Central API route dispatcher: validates the HTTP method against the route's
 * declared method map (returning 405 with `Allow`), enforces allowed `Origin`
 * centrally for every non-safe method before invoking any route handler, and
 * delegates to the matched handler.
 */
export async function dispatchRoute(
  request: Request,
  env: Env,
  handlers: MethodHandlers,
): Promise<Response> {
  const allowed = Object.keys(handlers) as HttpMethod[];
  const method = request.method.toUpperCase();
  if (!isHandledHttpMethod(method, handlers)) {
    return methodNotAllowedResponse(allowed);
  }
  const handler = handlers[method];
  if (handler === undefined) {
    return methodNotAllowedResponse(allowed);
  }
  if (!isSafeHttpMethod(method)) {
    const originRejection = rejectDisallowedOrigin(request, env);
    if (originRejection !== null) {
      return originRejection;
    }
  }
  return handler();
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
  ctx: ExecutionContext,
): Promise<AuthenticationOutcome> {
  const sessionToken = readSessionToken(request);
  if (sessionToken === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  const tokenHash = await hashSessionToken(sessionToken);
  const workspace = getWorkspace(ctx);
  const session = await workspace.authenticateSession({ tokenHash });
  if (session === null) {
    return { ok: false, response: unauthenticatedResponse() };
  }

  return {
    ok: true,
    auth: { identity: session.identity, sessionToken, sessionId: session.sessionId },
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
  ctx: ExecutionContext,
): Promise<AuthenticationOutcome> {
  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication;
  }
  if (!isAdminIdentity(authentication.auth.identity)) {
    return { ok: false, response: adminRequiredResponse() };
  }
  return authentication;
}

/** Runs an authenticated route handler with the verified session and Workspace DO stub. */
export async function withAuth(
  request: Request,
  ctx: ExecutionContext,
  handler: (context: AuthContext) => Promise<Response> | Response,
): Promise<Response> {
  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }
  return handler({ auth: authentication.auth, workspace: getWorkspace(ctx) });
}

/** Runs an Admin-only route handler with the verified Admin session and Workspace DO stub. */
export async function withAdmin(
  request: Request,
  ctx: ExecutionContext,
  handler: (context: AuthContext) => Promise<Response> | Response,
): Promise<Response> {
  const authentication = await authenticateAdminRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }
  return handler({ auth: authentication.auth, workspace: getWorkspace(ctx) });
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
  options: { allowEmpty?: boolean } = {},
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
