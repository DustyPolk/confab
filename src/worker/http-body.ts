/**
 * Pure Web-Standard bounded request-body reading shared by JSON routes and
 * binary Avatar uploads. Kept free of Workers-only globals so unit tests can
 * exercise every streaming and truncation edge case directly in Node.
 */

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

/**
 * Largest declared oversized body that is drained before returning 413. A
 * client that declares a moderately oversized body (for example a 200 KB
 * Message payload) finishes writing its request before the structured 413 is
 * returned, so it receives the JSON error instead of a reset connection. Much
 * larger bodies are rejected immediately without reading to keep the rejection
 * cheap against abusive payloads.
 */
const MAX_DRAINED_OVERSIZED_BODY_BYTES = 1024 * 1024;

export type ParseContentLengthResult =
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly bytes: number }
  | { readonly status: "invalid" };

/**
 * Parses a raw `Content-Length` header value into a non-negative safe integer
 * byte count. Returns `absent` when the header is missing, `invalid` for empty,
 * negative, non-numeric, or unsafe-integer values, and `ok` otherwise.
 */
export function parseContentLengthHeader(raw: string | null): ParseContentLengthResult {
  if (raw === null) {
    return { status: "absent" };
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return { status: "invalid" };
  }
  const bytes = Number(trimmed);
  if (!Number.isSafeInteger(bytes)) {
    return { status: "invalid" };
  }
  return { status: "ok", bytes };
}

export type ReadBoundedBytesResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "empty" }
  | { status: "too_large" }
  | { status: "invalid" };

export type ReadBoundedJsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 413; code: "payload_too_large"; message: string }
  | { ok: false; status: 400; code: "invalid_json"; message: string };

/**
 * Reads and discards a bounded oversized body so the client can finish its
 * upload and observe the structured 413 response. The drain is capped so an
 * attacker cannot force unbounded reads; failures are ignored because the 413
 * response is still correct.
 */
async function drainOversizedBody(request: Request, declaredLength: number): Promise<void> {
  if (declaredLength > MAX_DRAINED_OVERSIZED_BODY_BYTES || request.body === null) {
    return;
  }
  try {
    const reader = request.body.getReader();
    let drained = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      drained += value.byteLength;
      if (drained > MAX_DRAINED_OVERSIZED_BODY_BYTES) {
        await reader.cancel();
        return;
      }
    }
  } catch {
    // The connection may already be gone; the 413 response remains valid.
  }
}

/**
 * Reads a request body incrementally chunk-by-chunk up to `maxBytes`,
 * validating any declared `Content-Length` upfront and against the actual
 * stream length, and cancelling the stream immediately once `maxBytes` is
 * exceeded so chunked requests without `Content-Length` cannot buffer into
 * Worker heap.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<ReadBoundedBytesResult> {
  const contentLength = parseContentLengthHeader(request.headers.get("content-length"));
  if (contentLength.status === "invalid") {
    return { status: "invalid" };
  }
  let declaredLength: number | null = null;
  if (contentLength.status === "ok") {
    if (contentLength.bytes > maxBytes) {
      await drainOversizedBody(request, contentLength.bytes);
      return { status: "too_large" };
    }
    declaredLength = contentLength.bytes;
  }

  const body = request.body;
  if (body === null) {
    if (declaredLength !== null && declaredLength > 0) {
      return { status: "invalid" };
    }
    return { status: "empty" };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { status: "too_large" };
      }
      if (declaredLength !== null && totalBytes > declaredLength) {
        await reader.cancel().catch(() => {});
        return { status: "invalid" };
      }
      chunks.push(value);
    }
  } catch {
    return { status: "invalid" };
  }

  if (declaredLength !== null && totalBytes !== declaredLength) {
    return { status: "invalid" };
  }
  if (totalBytes === 0) {
    return { status: "empty" };
  }
  if (chunks.length === 1) {
    return { status: "ok", bytes: chunks[0]! };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", bytes: combined };
}

/**
 * Reads and parses a bounded UTF-8 JSON object body using `readBoundedBytes`. With `allowForm`, the
 * JSON may also be the `payload` field of a form, as GitHub's and Slack's webhooks send it.
 */
export async function readBoundedJsonObject(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
  options: { allowEmpty?: boolean; allowForm?: boolean } = {},
): Promise<ReadBoundedJsonObjectResult> {
  const read = await readBoundedBytes(request, maxBytes);
  if (read.status === "too_large") {
    return {
      ok: false,
      status: 413,
      code: "payload_too_large",
      message: "Request body is too large.",
    };
  }
  if (read.status === "invalid") {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body could not be read.",
    };
  }
  if (read.status === "empty") {
    if (options.allowEmpty === true) {
      return { ok: true, value: {} };
    }
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body must be valid JSON.",
    };
  }

  let text = new TextDecoder("utf-8").decode(read.bytes);
  if (options.allowForm === true && text.startsWith("payload=")) {
    text = new URLSearchParams(text).get("payload") ?? "";
  }
  if (options.allowEmpty === true && text.trim().length === 0) {
    return { ok: true, value: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body must be valid JSON.",
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "Request body must be a JSON object.",
    };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}
