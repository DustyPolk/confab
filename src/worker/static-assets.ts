import type { ConfigEnv } from "./config";
import {
  applyBaselineSecurityHeaders,
  applyStaticAssetHeaders,
  mediaTypeOf,
} from "./http-security";

export interface StaticAssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface StaticAssetEnv extends ConfigEnv {
  readonly ASSETS?: StaticAssetFetcher;
}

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
 * assets receive immutable caching strictly on HTTP 200 responses, non-200
 * responses receive `no-store`, SVG assets carry sandbox CSP, all responses
 * carry baseline security headers, and missing assets return 404 rather than
 * SPA fallback HTML.
 */
export async function handleStaticAsset(
  request: Request,
  env: StaticAssetEnv,
): Promise<Response> {
  if (env.ASSETS === undefined) {
    return plainTextNotFoundResponse();
  }

  const response = await env.ASSETS.fetch(request);
  const isHtmlFallback = mediaTypeOf(response.headers.get("content-type")) === "text/html";

  if (response.status === 404 || isHtmlFallback) {
    if (response.body !== null) {
      await response.body.cancel();
    }
    return plainTextNotFoundResponse();
  }

  const headers = new Headers(response.headers);
  applyStaticAssetHeaders(headers, {
    status: response.status,
    env,
    immutableOn200: true,
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Serves the built SPA HTML and root static files (such as `/favicon.svg`) via
 * `env.ASSETS`, attaching baseline security headers to every response, the
 * strict origin-bound SPA Content-Security-Policy to HTML documents, and
 * sandbox CSP to static SVG assets.
 */
export async function handleSpaAsset(request: Request, env: StaticAssetEnv): Promise<Response> {
  if (env.ASSETS === undefined) {
    return plainTextNotFoundResponse();
  }

  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  applyStaticAssetHeaders(headers, {
    status: response.status,
    env,
    immutableOn200: false,
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
