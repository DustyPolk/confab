/**
 * Concrete local-R2 storage containment module for Attachment bytes (ADR-0005).
 *
 * Every interaction with workerd's `FILES` R2 binding lives here:
 * - known-length streamed upload (`putAttachmentStream`),
 * - access-checked streamed download + response header translation (`getAttachmentDownload`),
 * - single-object delete (`deleteAttachmentObject`) and deterministic queued
 *   cleanup retries (`deleteQueuedAttachmentObjects`), and
 * - the non-mutating `_health/probe` `head` check (`probeAttachmentStorage`).
 *
 * All metadata, ownership, quotas, expiry, and cleanup-queue state remain in
 * Workspace Durable Object SQLite; this module performs only R2 transport I/O
 * and never runs inside a SQLite transaction.
 */
import {
  attachmentContentDisposition,
  isInlinePreviewContentType,
} from "../../shared/attachments";

/**
 * Sentinel object key probed with R2 `head` during health checks. Attachment
 * keys are always `obj_…` values, so this key is never created or read by any
 * application flow; the probe never writes, lists, or deletes objects.
 */
const HEALTH_PROBE_OBJECT_KEY = "_health/probe";

/** Structural view of `R2Bucket` operations used by this module. */
export interface AttachmentR2Object {
  readonly size: number;
}

export interface AttachmentR2ObjectBody extends AttachmentR2Object {
  readonly body: ReadableStream<Uint8Array>;
}

export interface AttachmentR2Bucket {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array,
  ): Promise<AttachmentR2Object | null>;
  get(key: string): Promise<AttachmentR2ObjectBody | null>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<AttachmentR2Object | null>;
}

type FixedLengthStreamConstructor = new (
  expectedLength: number,
) => TransformStream<Uint8Array, Uint8Array>;

export interface PutAttachmentStreamInput {
  objectKey: string;
  body: ReadableStream<Uint8Array>;
  declaredLength: number;
  maxBytes: number;
}

export type PutAttachmentStreamResult =
  | { status: "stored" }
  | { status: "exceeded_limit" }
  | { status: "incomplete" };

/**
 * Streams a known-length request body into local R2 under `objectKey` via
 * `FixedLengthStream`, counting bytes incrementally so oversized or truncated
 * streams fail without buffering the file in Worker heap.
 */
export async function putAttachmentStream(
  bucket: Pick<AttachmentR2Bucket, "put">,
  input: PutAttachmentStreamInput,
): Promise<PutAttachmentStreamResult> {
  const FixedLength = (
    globalThis as { FixedLengthStream?: FixedLengthStreamConstructor }
  ).FixedLengthStream;
  if (FixedLength === undefined) {
    throw new Error("FixedLengthStream is unavailable in this runtime.");
  }

  let countedBytes = 0;
  let exceededLimit = false;
  let streamFailed = false;

  const fixedLength = new FixedLength(input.declaredLength);
  const pump = input.body
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          countedBytes += chunk.byteLength;
          if (countedBytes > input.maxBytes || countedBytes > input.declaredLength) {
            exceededLimit = true;
            controller.error(new Error("Attachment upload exceeded its declared size."));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    )
    .pipeTo(fixedLength.writable)
    .catch(() => {
      streamFailed = true;
    });

  let stored: AttachmentR2Object | null = null;
  try {
    stored = await bucket.put(input.objectKey, fixedLength.readable);
  } catch {
    streamFailed = true;
  }
  await pump;

  const storedComplete =
    !streamFailed &&
    !exceededLimit &&
    stored !== null &&
    stored.size === input.declaredLength &&
    countedBytes === input.declaredLength &&
    input.declaredLength > 0;

  if (!storedComplete) {
    return exceededLimit ? { status: "exceeded_limit" } : { status: "incomplete" };
  }
  return { status: "stored" };
}

export interface GetAttachmentDownloadInput {
  objectKey: string;
  filename: string;
  contentType: string;
}

export interface AttachmentDownloadStream {
  body: ReadableStream<Uint8Array>;
  headers: Headers;
}

/**
 * Fetches one Attachment object stream from local R2 and constructs the
 * sandboxed HTTP download headers (inline preview for safe raster images only,
 * `attachment` + `nosniff` + `default-src 'none'; sandbox` CSP for every file).
 * Returns null when the object is missing in R2.
 */
export async function getAttachmentDownload(
  bucket: Pick<AttachmentR2Bucket, "get">,
  input: GetAttachmentDownloadInput,
): Promise<AttachmentDownloadStream | null> {
  const object = await bucket.get(input.objectKey);
  if (object === null) {
    return null;
  }

  const inline = isInlinePreviewContentType(input.contentType);
  const headers = new Headers({
    "content-type": input.contentType,
    "content-length": String(object.size),
    "content-disposition": attachmentContentDisposition(input.filename, inline),
    "cache-control": "private, no-store",
    // Defense in depth: even if a browser were tricked into rendering a
    // downloaded HTML/SVG response, scripts and subresources stay disabled.
    "content-security-policy": "default-src 'none'; sandbox",
  });
  return { body: object.body, headers };
}

/**
 * Stores validated Avatar bytes (already bounded at <= 5 MiB and magic-byte
 * checked) into local R2 under an opaque key.
 */
export async function putAvatarBytes(
  bucket: Pick<AttachmentR2Bucket, "put">,
  input: { objectKey: string; bytes: Uint8Array },
): Promise<boolean> {
  if (input.bytes.byteLength <= 0) {
    return false;
  }
  const stored = await bucket.put(input.objectKey, input.bytes);
  return stored !== null && stored.size === input.bytes.byteLength;
}

export interface GetAvatarDownloadInput {
  objectKey: string;
  contentType: string;
}

/**
 * Fetches one Avatar image stream from local R2 with immutable private cache
 * headers and sandboxed inline delivery headers. Returns null when missing.
 */
export async function getAvatarDownload(
  bucket: Pick<AttachmentR2Bucket, "get">,
  input: GetAvatarDownloadInput,
): Promise<AttachmentDownloadStream | null> {
  const object = await bucket.get(input.objectKey);
  if (object === null) {
    return null;
  }

  const headers = new Headers({
    "content-type": input.contentType,
    "content-length": String(object.size),
    "content-disposition": "inline",
    "cache-control": "private, max-age=31536000, immutable",
    "content-security-policy": "default-src 'none'; sandbox",
  });
  return { body: object.body, headers };
}

/** Deletes a single R2 object by opaque key. */
export async function deleteAttachmentObject(
  bucket: Pick<AttachmentR2Bucket, "delete">,
  objectKey: string,
): Promise<void> {
  await bucket.delete(objectKey);
}

export type AttachmentCleanupRow = {
  object_key: string;
  attachment_id: string;
  reason: string;
  queued_at: string;
};

export interface AttachmentCleanupAttemptResult {
  /** Object keys whose R2 delete succeeded; their queue rows may be removed. */
  deletedKeys: string[];
  /** Object keys whose R2 delete failed; their queue rows stay for retry. */
  failedKeys: string[];
}

/**
 * Attempts to delete every queued R2 object one key at a time so one failure
 * never hides or aborts the others. Resolves with `deletedKeys` and
 * `failedKeys` instead of throwing so callers can remove only succeeded queue
 * rows and retry failures on the next alarm sweep.
 */
export async function deleteQueuedObjectKeys(
  bucket: Pick<AttachmentR2Bucket, "delete">,
  objectKeys: readonly string[],
): Promise<AttachmentCleanupAttemptResult> {
  const deletedKeys: string[] = [];
  const failedKeys: string[] = [];
  for (const objectKey of objectKeys) {
    try {
      await bucket.delete(objectKey);
      deletedKeys.push(objectKey);
    } catch {
      failedKeys.push(objectKey);
    }
  }
  return { deletedKeys, failedKeys };
}

export async function deleteQueuedAttachmentObjects(
  bucket: Pick<AttachmentR2Bucket, "delete">,
  rows: readonly AttachmentCleanupRow[],
): Promise<AttachmentCleanupAttemptResult> {
  return deleteQueuedObjectKeys(
    bucket,
    rows.map((row) => row.object_key),
  );
}

export type AttachmentStorageProbeResult =
  | { ok: true }
  | { ok: false; error: unknown };

/**
 * Checks the local R2 binding with a minimal non-mutating `head` of the
 * never-created `_health/probe` sentinel key. A missing object is healthy (the
 * binding answered); any binding or transport error reports unhealthy.
 */
export async function probeAttachmentStorage(
  bucket: Pick<AttachmentR2Bucket, "head">,
): Promise<AttachmentStorageProbeResult> {
  try {
    await bucket.head(HEALTH_PROBE_OBJECT_KEY);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
