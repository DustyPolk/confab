import type { Env } from "./env";
import {
  SPA_CONTENT_SECURITY_POLICY,
  applyBaselineSecurityHeaders,
} from "./http";

function plainTextNotFoundResponse(): Response {
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  applyBaselineSecurityHeaders(headers);
  return new Response("Not found", { status: 404, headers });
}

/**
 * Serves built SPA assets under /assets/. This route is Worker-first so hashed
 * assets can be marked immutable, carry baseline security headers, and return
 * 404 for missing assets rather than SPA fallback HTML.
 */
export async function handleStaticAsset(request: Request, env: Env): Promise<Response> {
  if (env.ASSETS === undefined) {
    return plainTextNotFoundResponse();
  }

  const response = await env.ASSETS.fetch(request);
  const contentType = response.headers.get("content-type") ?? "";
  const isHtmlFallback = contentType.includes("text/html");

  if (response.status === 404 || isHtmlFallback) {
    if (response.body !== null) {
      await response.body.cancel();
    }
    return plainTextNotFoundResponse();
  }

  const headers = new Headers(response.headers);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  applyBaselineSecurityHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Serves the built SPA HTML and root static files (such as `/favicon.svg`) via
 * `env.ASSETS`, attaching baseline security headers to every response and the
 * strict SPA Content-Security-Policy to HTML documents.
 */
export async function handleSpaAsset(request: Request, env: Env): Promise<Response> {
  if (env.ASSETS === undefined) {
    return plainTextNotFoundResponse();
  }

  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  applyBaselineSecurityHeaders(headers);
  const contentType = headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    headers.set("content-security-policy", SPA_CONTENT_SECURITY_POLICY);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
