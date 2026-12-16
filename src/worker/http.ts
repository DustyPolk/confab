import type { ApiErrorBody } from "../shared/api";

export type { ApiErrorBody };

export interface JsonResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  cacheControl?: string;
}

/** Maximum accepted JSON request body size for JSON API endpoints other than Message sends (16 KiB). */
export const MAX_JSON_BODY_BYTES = 16 * 1024;

/**
 * Maximum accepted JSON body for Message sends. A valid 10,000-code-point
 * body can be up to 120,000 bytes when every code point is written as a
 * `\uXXXX` escape (for example a surrogate pair); 128 KiB bounds that while
 * keeping the endpoint's body small. Oversized Message bodies are rejected by
 * validation after parsing rather than by truncation.
 */
export const MAX_MESSAGE_JSON_BODY_BYTES = 128 * 1024;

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

export type JsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response };

/**
 * Reads a bounded JSON object body. Rejects oversized payloads with 413 and
 * malformed or non-object JSON with 400 before any endpoint logic runs.
 */
export async function readJsonObject(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<JsonObjectResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declaredLength = Number(contentLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        response: errorResponse(413, "payload_too_large", "Request body is too large."),
      };
    }
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body could not be read."),
    };
  }

  if (new TextEncoder().encode(text).length > maxBytes) {
    return {
      ok: false,
      response: errorResponse(413, "payload_too_large", "Request body is too large."),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body must be valid JSON."),
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_json", "Request body must be a JSON object."),
    };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}
