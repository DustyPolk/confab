/**
 * Centralized HTTP security header and Content-Security-Policy module for the
 * Worker. Owns baseline defense-in-depth headers (matching `docker/Caddyfile`
 * so direct `workerd` deployments never drift from Caddy-proxied deployments)
 * and response-kind CSP rules so no Worker response path duplicates or drops
 * security headers.
 *
 * Kept pure Web-Standard (no Workers-only globals) so unit tests exercise the
 * policy directly in Node alongside live `workerd` integration tests.
 */
import { resolveAppOrigin, type ConfigEnv } from "./config";

/**
 * Baseline browser defense-in-depth headers emitted on every Worker response. The app itself may ask for the
 * microphone, for Voice messages. The browser still asks the person.
 */
export const BASELINE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), geolocation=(), microphone=(self), payment=(), usb=()",
} as const;

/** HSTS value, matching the one `docker/Caddyfile` sends. */
export const STRICT_TRANSPORT_SECURITY = "max-age=31536000; includeSubDomains";

/**
 * Adds Strict-Transport-Security when `APP_URL` is https, so a deployment
 * behind any TLS terminator gets HSTS, not only one behind the shipped Caddy.
 * WebSocket upgrade (101) responses pass through untouched.
 */
export function withStrictTransportSecurity(response: Response, env: ConfigEnv): Response {
  if (response.status === 101 || resolveAppOrigin(env)?.startsWith("https://") !== true) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("strict-transport-security", STRICT_TRANSPORT_SECURITY);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Strict sandbox CSP for Attachment/Avatar downloads and direct static SVG navigation. */
export const SANDBOX_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

/**
 * What a page may use a Member's uploaded file for: show it, play it, download it, or
 * open it in a tab. `fetch()` sends "empty".
 */
const UPLOAD_FETCH_DESTINATIONS: ReadonlySet<string> = new Set([
  "audio",
  "document",
  "empty",
  "image",
  "video",
]);

/**
 * Whether the browser wants an uploaded file as code, such as a script, a
 * stylesheet, or a worker. Uploads share the app's origin, so without this
 * check `script-src 'self'` would accept a script that a Member uploaded.
 * Clients that send no `Sec-Fetch-Dest` run no scripts from here.
 */
export function wantsUploadAsCode(request: Request): boolean {
  const destination = request.headers.get("sec-fetch-dest");
  return destination !== null && !UPLOAD_FETCH_DESTINATIONS.has(destination);
}

/** Restrictive sandbox CSP applied to static SVG assets served by the Worker. */
export const SVG_SANDBOX_CONTENT_SECURITY_POLICY = SANDBOX_CONTENT_SECURITY_POLICY;

/** Long-lived immutable cache header applied strictly to HTTP 200 hashed static assets. */
export const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";

export type HttpSecurityPolicyKind =
  | { readonly kind: "baseline" }
  | { readonly kind: "spa-html"; readonly env: ConfigEnv }
  | { readonly kind: "svg-asset" }
  | { readonly kind: "sandboxed-download" };

/**
 * Derives the exact WebSocket origin (`ws://<host>` or `wss://<host>`) from
 * `APP_URL`, returning null when `APP_URL` is missing or invalid.
 */
export function resolveAppWebSocketOrigin(env: ConfigEnv): string | null {
  const origin = resolveAppOrigin(env);
  if (origin === null) {
    return null;
  }
  if (origin.startsWith("https://")) {
    return `wss://${origin.slice("https://".length)}`;
  }
  if (origin.startsWith("http://")) {
    return `ws://${origin.slice("http://".length)}`;
  }
  return null;
}

/**
 * Builds the strict SPA Content-Security-Policy for HTML documents.
 * Derives `connect-src` WebSocket access strictly from `APP_URL` (removing
 * wildcard `ws:`/`wss:`) and restricts `img-src` to `'self' blob: data:`. The whiteboard editor
 * draws its cursors and icons from `data:` URLs. `media-src` has `blob:` to play a Voice message
 * before it is sent.
 */
export function buildSpaContentSecurityPolicy(env: ConfigEnv): string {
  const wsOrigin = resolveAppWebSocketOrigin(env);
  const connectSrc = wsOrigin === null ? "'self'" : `'self' ${wsOrigin}`;
  return `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src ${connectSrc}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`;
}

/** Extracts the lowercase MIME essence (`type/subtype`) from a Content-Type header. */
export function mediaTypeOf(contentType: string | null): string {
  if (contentType === null) {
    return "";
  }
  const semicolon = contentType.indexOf(";");
  const raw = semicolon === -1 ? contentType : contentType.slice(0, semicolon);
  return raw.trim().toLowerCase();
}

/** Applies baseline security headers without weakening stricter per-route CSP headers. */
export function applyBaselineSecurityHeaders(headers: Headers): void {
  headers.set("x-content-type-options", BASELINE_SECURITY_HEADERS["x-content-type-options"]);
  headers.set("x-frame-options", BASELINE_SECURITY_HEADERS["x-frame-options"]);
  headers.set("referrer-policy", BASELINE_SECURITY_HEADERS["referrer-policy"]);
  headers.set("permissions-policy", BASELINE_SECURITY_HEADERS["permissions-policy"]);
}

/**
 * Applies the unified Worker HTTP security header policy for a specific
 * response kind so baseline headers and CSP stay authoritative in one module.
 */
export function applyHttpSecurityHeaders(
  headers: Headers,
  policy: HttpSecurityPolicyKind = { kind: "baseline" },
): void {
  applyBaselineSecurityHeaders(headers);
  switch (policy.kind) {
    case "baseline":
      return;
    case "spa-html":
      headers.set("content-security-policy", buildSpaContentSecurityPolicy(policy.env));
      return;
    case "svg-asset":
      headers.set("content-security-policy", SVG_SANDBOX_CONTENT_SECURITY_POLICY);
      return;
    case "sandboxed-download":
      headers.set("content-security-policy", SANDBOX_CONTENT_SECURITY_POLICY);
      return;
    default: {
      const _exhaustive: never = policy;
      return _exhaustive;
    }
  }
}

export interface StaticAssetHeaderOptions {
  readonly status: number;
  readonly env: ConfigEnv;
  readonly immutableOn200: boolean;
}

/**
 * Applies baseline headers, response-type CSP (tight SPA CSP for HTML, sandbox
 * CSP for static SVGs), and 200-only immutable caching for static asset responses.
 */
export function applyStaticAssetHeaders(
  headers: Headers,
  options: StaticAssetHeaderOptions,
): void {
  const mediaType = mediaTypeOf(headers.get("content-type"));
  if (mediaType === "text/html") {
    applyHttpSecurityHeaders(headers, { kind: "spa-html", env: options.env });
  } else if (mediaType === "image/svg+xml") {
    applyHttpSecurityHeaders(headers, { kind: "svg-asset" });
  } else {
    applyHttpSecurityHeaders(headers, { kind: "baseline" });
  }

  if (options.immutableOn200) {
    headers.set(
      "cache-control",
      options.status === 200 ? IMMUTABLE_ASSET_CACHE_CONTROL : "no-store",
    );
  }
}
