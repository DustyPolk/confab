import { readFileSync } from "node:fs";

import type { Attachment } from "../../src/shared/api";
import { assertAttachmentSummary } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";

/** Builds the API path for one Attachment's upload/download resource. */
export function attachmentPath(attachmentId: string): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}`;
}

export interface UploadAttachmentOptions {
  filename: string;
  /** Defaults to application/octet-stream, matching the documented protocol. */
  contentType?: string;
  bytes: Uint8Array;
  /** Overrides the Origin header; null omits it even for POST. */
  origin?: string | null;
  /** Extra headers for negative tests (for example a malformed filename header). */
  headers?: Record<string, string>;
  /** Omit the `X-Confab-Filename` header entirely (malformed upload). */
  omitFilename?: boolean;
  /**
   * Send the bytes as a chunked stream without Content-Length (malformed
   * upload: the protocol requires a declared length for streamed R2 writes).
   */
  streamed?: boolean;
}

/**
 * Uploads one raw Attachment through the real API (`POST /api/attachments`).
 * Returns the raw response so negative tests can assert status codes.
 */
export function uploadAttachment(
  client: HttpClient,
  options: UploadAttachmentOptions,
): Promise<HttpResponse> {
  const headers: Record<string, string> = {};
  if (options.contentType !== undefined) {
    headers["content-type"] = options.contentType;
  }
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name] = value;
  }
  const hasFilenameHeader = Object.keys(headers).some(
    (name) => name.toLowerCase() === "x-confab-filename",
  );
  if (options.omitFilename !== true && !hasFilenameHeader) {
    headers["x-confab-filename"] = encodeURIComponent(options.filename);
  }

  if (options.streamed === true) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(options.bytes);
        controller.close();
      },
    });
    return client.post("/api/attachments", {
      body: stream,
      headers,
      ...(options.origin !== undefined ? { origin: options.origin } : {}),
    });
  }

  return client.post("/api/attachments", {
    body: options.bytes,
    headers,
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface UploadedAttachment {
  response: HttpResponse;
  attachment: Attachment;
  expiresAt: string;
}

/**
 * Uploads one pending Attachment as a fixture and returns its metadata. Fails
 * loudly unless the server answers 201; negative cases use `uploadAttachment`.
 */
export async function uploadPendingAttachment(
  client: HttpClient,
  options: UploadAttachmentOptions,
): Promise<UploadedAttachment> {
  const response = await uploadAttachment(client, options);
  if (response.status !== 201) {
    throw new Error(
      `Attachment upload of ${options.filename} failed with HTTP ${response.status}: ${response.bodyText}`,
    );
  }
  const body = response.json<{ attachment?: unknown; expiresAt?: unknown }>();
  if (typeof body.expiresAt !== "string") {
    throw new Error(`Attachment upload response is missing expiresAt: ${response.bodyText}`);
  }
  return {
    response,
    attachment: assertAttachmentSummary(response, body.attachment),
    expiresAt: body.expiresAt,
  };
}

/** Downloads one Attachment through the real API; returns the raw response. */
export function downloadAttachment(
  client: HttpClient,
  attachmentId: string,
  options: { signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  return client.get(attachmentPath(attachmentId), { signal: options.signal });
}

/** Deterministic binary content for streaming and round-trip assertions. */
export function attachmentBytes(length: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) & 0xff;
  }
  return bytes;
}

/** Smallest valid PNG (1x1 transparent pixel) for inline-preview tests. */
export function tinyPngBytes(): Uint8Array {
  return Uint8Array.from(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
}

/** Three seconds of a test picture, taller than wide, with sound: H.264 in a `.mov`, as from an iPhone, or VP8 in a `.webm`. */
export function videoBytes(kind: "mov" | "webm"): Uint8Array {
  return readFileSync(new URL(`./videos/portrait.${kind}`, import.meta.url));
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}
