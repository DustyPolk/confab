/**
 * Pure Web-Standard declarative parameterized HTTP router and baseline JSON
 * response primitives. Kept free of Workers-only globals so unit tests can
 * exercise path decoding, method allowlists, CSRF Origin enforcement, and
 * declarative auth gating directly in Node.
 */
import type { ApiErrorBody } from "../shared/api";
import { isOriginAllowed, type ConfigEnv } from "./config";
import {
  BASELINE_SECURITY_HEADERS,
  applyBaselineSecurityHeaders,
} from "./http-security";

export { BASELINE_SECURITY_HEADERS, applyBaselineSecurityHeaders };

export interface JsonResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  cacheControl?: string;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who may call a route. `webhook` is for tools, which send no Origin: the secret in the path is the
 * permission, and the handler must read no cookie. `bot` is for a bot's program, which sends no
 * Origin either: the key in `Authorization` is the permission, and no cookie is read.
 */
export type AuthLevel = "public" | "webhook" | "bot" | "member" | "admin";

/** All that a bot route knows about its caller. The Workspace DO says whose key it is, if anyone's. */
export interface BotAuth {
  readonly botKeyHash: string;
}

/** Extracts `:param` names from a route path pattern into a readonly string record. */
export type PathParams<TPath extends string> =
  TPath extends `${string}:${infer Param}/${infer Rest}`
    ? { readonly [K in Param | keyof PathParams<`/${Rest}`>]: string }
    : TPath extends `${string}:${infer Param}`
      ? { readonly [K in Param]: string }
      : Readonly<Record<never, never>>;

export interface PublicRouteContext<
  TEnv extends ConfigEnv,
  TCtx,
  TParams extends Readonly<Record<string, string>> = Readonly<Record<never, never>>,
> {
  readonly request: Request;
  readonly env: TEnv;
  readonly ctx: TCtx;
  readonly params: TParams;
}

export type AuthenticatedRouteContext<
  TEnv extends ConfigEnv,
  TCtx,
  TAuth extends object,
  TParams extends Readonly<Record<string, string>> = Readonly<Record<never, never>>,
> = PublicRouteContext<TEnv, TCtx, TParams> & TAuth;

export type AuthOutcome<TAuth extends object> =
  | { readonly ok: true; readonly context: TAuth }
  | { readonly ok: false; readonly response: Response };

export interface RouterAuthHandlers<TEnv extends ConfigEnv, TCtx, TAuth extends object> {
  readonly authenticateMember: (
    request: Request,
    env: TEnv,
    ctx: TCtx,
  ) => Promise<AuthOutcome<TAuth>> | AuthOutcome<TAuth>;
  readonly authenticateAdmin: (
    request: Request,
    env: TEnv,
    ctx: TCtx,
  ) => Promise<AuthOutcome<TAuth>> | AuthOutcome<TAuth>;
  /** Refuses a request without a well-formed key. It gets no `env` or `ctx`, so it can't look one up. */
  readonly authenticateBot: (request: Request) => Promise<AuthOutcome<BotAuth>> | AuthOutcome<BotAuth>;
}

type PublicRouteHandler<TEnv extends ConfigEnv, TCtx, TParams extends Readonly<Record<string, string>>> = (
  context: PublicRouteContext<TEnv, TCtx, TParams>,
) => Promise<Response> | Response;

type AuthRouteHandler<
  TEnv extends ConfigEnv,
  TCtx,
  TAuth extends object,
  TParams extends Readonly<Record<string, string>>,
> = (
  context: AuthenticatedRouteContext<TEnv, TCtx, TAuth, TParams>,
) => Promise<Response> | Response;

/** Erased route definition stored inside a declarative route table. */
export type RouteDefinition<TEnv extends ConfigEnv, TCtx, TAuth extends object> =
  | {
      readonly method: HttpMethod;
      readonly path: string;
      readonly auth: "public" | "webhook";
      readonly handler: PublicRouteHandler<TEnv, TCtx, Readonly<Record<string, string>>>;
    }
  | {
      readonly method: HttpMethod;
      readonly path: string;
      readonly auth: "bot";
      readonly handler: AuthRouteHandler<TEnv, TCtx, BotAuth, Readonly<Record<string, string>>>;
    }
  | {
      readonly method: HttpMethod;
      readonly path: string;
      readonly auth: "member" | "admin";
      readonly handler: AuthRouteHandler<TEnv, TCtx, TAuth, Readonly<Record<string, string>>>;
    };

export interface RouteBuilder<TEnv extends ConfigEnv, TCtx, TAuth extends object> {
  public<TPath extends string>(
    method: HttpMethod,
    path: TPath,
    handler: PublicRouteHandler<TEnv, TCtx, PathParams<TPath>>,
  ): RouteDefinition<TEnv, TCtx, TAuth>;
  webhook<TPath extends string>(
    method: HttpMethod,
    path: TPath,
    handler: PublicRouteHandler<TEnv, TCtx, PathParams<TPath>>,
  ): RouteDefinition<TEnv, TCtx, TAuth>;
  bot<TPath extends string>(
    method: HttpMethod,
    path: TPath,
    handler: AuthRouteHandler<TEnv, TCtx, BotAuth, PathParams<TPath>>,
  ): RouteDefinition<TEnv, TCtx, TAuth>;
  member<TPath extends string>(
    method: HttpMethod,
    path: TPath,
    handler: AuthRouteHandler<TEnv, TCtx, TAuth, PathParams<TPath>>,
  ): RouteDefinition<TEnv, TCtx, TAuth>;
  admin<TPath extends string>(
    method: HttpMethod,
    path: TPath,
    handler: AuthRouteHandler<TEnv, TCtx, TAuth, PathParams<TPath>>,
  ): RouteDefinition<TEnv, TCtx, TAuth>;
}

export interface RouterOptions<TEnv extends ConfigEnv, TCtx, TAuth extends object> {
  readonly routes: readonly RouteDefinition<TEnv, TCtx, TAuth>[];
  readonly auth: RouterAuthHandlers<TEnv, TCtx, TAuth>;
  /**
   * Optional post-handler transform applied to every authenticated route
   * response (e.g. refreshing the session `Set-Cookie` header whenever
   * server-side session rolling occurred).
   */
  readonly onAuthenticatedResponse?: (
    response: Response,
    context: { readonly env: TEnv; readonly auth: TAuth },
  ) => Response;
}

export interface Router<TEnv extends ConfigEnv, TCtx> {
  handle(request: Request, env: TEnv, ctx: TCtx): Promise<Response>;
}

const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

function isHttpMethod(method: string): method is HttpMethod {
  return ALLOWED_HTTP_METHODS.has(method);
}

const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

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

export function methodNotAllowedResponse(allowed: readonly HttpMethod[]): Response {
  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: allowed.join(", "),
  });
}

export function notFoundResponse(message = "Not found"): Response {
  return errorResponse(404, "not_found", message);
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
export function rejectDisallowedOrigin(request: Request, env: ConfigEnv): Response | null {
  if (isOriginAllowed(request.headers.get("origin"), env)) {
    return null;
  }
  return errorResponse(
    403,
    "origin_not_allowed",
    "Requests must come from the configured application origin.",
  );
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

/**
 * Defines a declarative route table with compile-time `:param` inference and
 * auth-level checking between each path pattern and its handler.
 */
export function defineRoutes<TEnv extends ConfigEnv, TCtx, TAuth extends object>(
  build: (r: RouteBuilder<TEnv, TCtx, TAuth>) => readonly RouteDefinition<TEnv, TCtx, TAuth>[],
): readonly RouteDefinition<TEnv, TCtx, TAuth>[] {
  const builder: RouteBuilder<TEnv, TCtx, TAuth> = {
    public(method, path, handler) {
      return {
        method,
        path,
        auth: "public",
        handler: handler as PublicRouteHandler<TEnv, TCtx, Readonly<Record<string, string>>>,
      };
    },
    webhook(method, path, handler) {
      return {
        method,
        path,
        auth: "webhook",
        handler: handler as PublicRouteHandler<TEnv, TCtx, Readonly<Record<string, string>>>,
      };
    },
    bot(method, path, handler) {
      return {
        method,
        path,
        auth: "bot",
        handler: handler as AuthRouteHandler<TEnv, TCtx, BotAuth, Readonly<Record<string, string>>>,
      };
    },
    member(method, path, handler) {
      return {
        method,
        path,
        auth: "member",
        handler: handler as AuthRouteHandler<TEnv, TCtx, TAuth, Readonly<Record<string, string>>>,
      };
    },
    admin(method, path, handler) {
      return {
        method,
        path,
        auth: "admin",
        handler: handler as AuthRouteHandler<TEnv, TCtx, TAuth, Readonly<Record<string, string>>>,
      };
    },
  };
  return build(builder);
}

type PathSegment =
  | { readonly kind: "static"; readonly value: string }
  | { readonly kind: "param"; readonly name: string };

interface CompiledPathGroup<TEnv extends ConfigEnv, TCtx, TAuth extends object> {
  readonly segments: readonly PathSegment[];
  readonly methods: Map<HttpMethod, RouteDefinition<TEnv, TCtx, TAuth>>;
}

const PARAM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

function parseRoutePattern(path: string): readonly PathSegment[] {
  if (!path.startsWith("/")) {
    throw new Error(`Route path must start with '/': ${path}`);
  }
  if (path.includes("?") || path.includes("#")) {
    throw new Error(`Route path must not contain query or fragment: ${path}`);
  }
  if (path.length > 1 && path.endsWith("/")) {
    throw new Error(`Route path must not end with '/': ${path}`);
  }
  if (path === "/") {
    return [];
  }
  const rawSegments = path.slice(1).split("/");
  const seenParams = new Set<string>();
  return rawSegments.map((segment) => {
    if (segment.length === 0) {
      throw new Error(`Route path contains an empty segment: ${path}`);
    }
    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      if (!PARAM_NAME_PATTERN.test(name)) {
        throw new Error(`Invalid parameter name ':${name}' in route path: ${path}`);
      }
      if (seenParams.has(name)) {
        throw new Error(`Duplicate parameter name ':${name}' in route path: ${path}`);
      }
      seenParams.add(name);
      return { kind: "param", name };
    }
    return { kind: "static", value: segment };
  });
}

function sameParamNames(
  left: readonly PathSegment[],
  right: readonly PathSegment[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.kind === "param" && b.kind === "param" && a.name !== b.name) {
      return false;
    }
  }
  return true;
}

function structuralKey(segments: readonly PathSegment[]): string {
  return segments.map((segment) => (segment.kind === "param" ? ":" : segment.value)).join("/");
}

/** Orders more-specific path patterns before parameterized ones at equal segment count. */
function compareSpecificity(
  left: readonly PathSegment[],
  right: readonly PathSegment[],
): number {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.kind !== b.kind) {
      return a.kind === "static" ? -1 : 1;
    }
  }
  return 0;
}

function splitPathname(pathname: string): readonly string[] {
  if (pathname === "/") {
    return [];
  }
  return pathname.slice(1).split("/");
}

function matchGroup<TEnv extends ConfigEnv, TCtx, TAuth extends object>(
  group: CompiledPathGroup<TEnv, TCtx, TAuth>,
  rawSegments: readonly string[],
): Record<string, string> | null {
  if (group.segments.length !== rawSegments.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < group.segments.length; i += 1) {
    const patternSegment = group.segments[i]!;
    const rawSegment = rawSegments[i]!;
    if (patternSegment.kind === "static") {
      if (rawSegment !== patternSegment.value) {
        return null;
      }
    } else {
      const decoded = decodePathSegment(rawSegment);
      if (decoded === null) {
        return null;
      }
      params[patternSegment.name] = decoded;
    }
  }
  return params;
}

export function createRouter<TEnv extends ConfigEnv, TCtx, TAuth extends object>(
  options: RouterOptions<TEnv, TCtx, TAuth>,
): Router<TEnv, TCtx> {
  const groupsByKey = new Map<string, CompiledPathGroup<TEnv, TCtx, TAuth>>();
  const groupsByLength = new Map<number, CompiledPathGroup<TEnv, TCtx, TAuth>[]>();

  for (const route of options.routes) {
    const segments = parseRoutePattern(route.path);
    const key = structuralKey(segments);
    let group = groupsByKey.get(key);
    if (group === undefined) {
      group = { segments, methods: new Map() };
      groupsByKey.set(key, group);
      let bucket = groupsByLength.get(segments.length);
      if (bucket === undefined) {
        bucket = [];
        groupsByLength.set(segments.length, bucket);
      }
      bucket.push(group);
    } else if (!sameParamNames(group.segments, segments)) {
      throw new Error(`Conflicting parameter names for route pattern: ${route.path}`);
    }
    if (group.methods.has(route.method)) {
      throw new Error(`Duplicate route registration: ${route.method} ${route.path}`);
    }
    group.methods.set(route.method, route);
  }

  for (const bucket of groupsByLength.values()) {
    bucket.sort((a, b) => compareSpecificity(a.segments, b.segments));
  }

  return {
    async handle(request: Request, env: TEnv, ctx: TCtx): Promise<Response> {
      const { pathname } = new URL(request.url);
      const rawSegments = splitPathname(pathname);
      const candidates = groupsByLength.get(rawSegments.length);
      if (candidates === undefined) {
        return notFoundResponse();
      }

      for (const group of candidates) {
        const params = matchGroup(group, rawSegments);
        if (params === null) {
          continue;
        }
        const method = request.method.toUpperCase();
        const route = isHttpMethod(method) ? group.methods.get(method) : undefined;
        if (route === undefined) {
          return methodNotAllowedResponse(Array.from(group.methods.keys()));
        }
        if (!isSafeHttpMethod(method) && route.auth !== "webhook" && route.auth !== "bot") {
          const originRejection = rejectDisallowedOrigin(request, env);
          if (originRejection !== null) {
            return originRejection;
          }
        }
        if (route.auth === "public" || route.auth === "webhook") {
          return route.handler({ request, env, ctx, params });
        }
        if (route.auth === "bot") {
          const bot = await options.auth.authenticateBot(request);
          return bot.ok ? route.handler({ request, env, ctx, params, ...bot.context }) : bot.response;
        }
        const outcome =
          route.auth === "admin"
            ? await options.auth.authenticateAdmin(request, env, ctx)
            : await options.auth.authenticateMember(request, env, ctx);
        if (!outcome.ok) {
          return outcome.response;
        }
        const response = await route.handler({ request, env, ctx, params, ...outcome.context });
        return options.onAuthenticatedResponse === undefined
          ? response
          : options.onAuthenticatedResponse(response, { env, auth: outcome.context });
      }

      return notFoundResponse();
    },
  };
}
