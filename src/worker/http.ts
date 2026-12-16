export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

export interface JsonResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  cacheControl?: string;
}

/** JSON response for API endpoints; API responses are never cached by default. */
export function jsonResponse(body: unknown, options: JsonResponseOptions = {}): Response {
  const headers = new Headers(options.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", options.cacheControl ?? "no-store");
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
): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return jsonResponse(body, { status, headers });
}
