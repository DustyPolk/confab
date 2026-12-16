import type { Env } from "./env";

/**
 * Serves built SPA assets under /assets/. This route is Worker-first so hashed
 * assets can be marked immutable and a missing asset returns 404 rather than
 * the SPA fallback HTML that workerd's static assets would otherwise return.
 */
export async function handleStaticAsset(request: Request, env: Env): Promise<Response> {
  if (env.ASSETS === undefined) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const response = await env.ASSETS.fetch(request);
  const contentType = response.headers.get("content-type") ?? "";
  const isHtmlFallback = contentType.includes("text/html");

  if (response.status === 404 || isHtmlFallback) {
    if (response.body !== null) {
      await response.body.cancel();
    }
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const headers = new Headers(response.headers);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
