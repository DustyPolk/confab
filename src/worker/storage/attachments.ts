/**
 * Concrete local-R2 storage containment module for Attachment and Avatar bytes
 * (ADR-0005).
 *
 * Every interaction with workerd's `FILES` R2 binding lives here:
 * - known-length streamed Attachment upload (`putAttachmentStream`),
 * - bounded Avatar byte upload (`putAvatarBytes`),
 * - sandboxed Attachment and Avatar downloads + HTTP header translation
 *   (`getAttachmentDownload`, `getAvatarDownload`),
 * - deletion of queued object keys (`deleteQueuedObjectKeys`), the only R2
 *   delete in the Worker, which the Workspace Durable Object's maintenance
 *   sweep calls once a key's delete grace has passed, and
 * - the non-mutating `_health/probe` `head` check (`probeAttachmentStorage`).
 *
 * All metadata, ownership, quotas, expiry, and cleanup-queue state remain in
 * Workspace Durable Object SQLite; this module performs only R2 transport I/O
 * and never runs inside a SQLite transaction.
 */
import {
  type ByteRange,
  attachmentContentDisposition,
  isInlinePreviewContentType,
} from "../../shared/attachments";
import { MAX_AVATAR_BYTES } from "../../shared/avatar";
import { applyHttpSecurityHeaders } from "../http-security";

/**
 * Sentinel object key probed with R2 `head` during health checks. Application
 * object keys are always `obj_…` or `avtobj_…`, so this key is never created
 * or read by any application flow; the probe never writes, lists, or deletes
 * objects.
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
  get(key: string, options?: { range: ByteRange }): Promise<AttachmentR2ObjectBody | null>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<AttachmentR2Object | null>;
}

/**
 * The `FILES` binding as the rest of the Worker holds it: every R2 operation
 * this module uses but `delete` (`Env.FILES` is `R2Bucket` without `delete`).
 * An object may be deleted only once its key has waited out the R2 delete
 * grace in a cleanup queue, so the type checker refuses `delete` everywhere,
 * and `deleteQueuedObjectKeys` below is the one place that puts it back.
 */
export type FilesBucket = Omit<AttachmentR2Bucket, "delete">;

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

function buildSandboxedDownloadHeaders(input: {
  contentType: string;
  contentLength: number;
  contentDisposition: string;
  cacheControl: string;
}): Headers {
  const headers = new Headers({
    "content-type": input.contentType,
    "content-length": String(input.contentLength),
    "content-disposition": input.contentDisposition,
    "cache-control": input.cacheControl,
  });
  // Defense in depth: even if a browser were tricked into rendering a
  // downloaded file response, scripts and subresources stay disabled.
  applyHttpSecurityHeaders(headers, { kind: "sandboxed-download" });
  return headers;
}

/**
 * Streams a known-length request body into local R2 under `objectKey` via
 * `FixedLengthStream`, counting bytes incrementally so oversized or truncated
 * streams fail without buffering the file in Worker heap.
 */
export async function putAttachmentStream(
  bucket: Pick<AttachmentR2Bucket, "put">,
  input: PutAttachmentStreamInput,
): Promise<PutAttachmentStreamResult> {
  if (!Number.isSafeInteger(input.declaredLength) || input.declaredLength <= 0) {
    await input.body.cancel().catch(() => {});
    return { status: "incomplete" };
  }
  if (input.declaredLength > input.maxBytes) {
    await input.body.cancel().catch(() => {});
    return { status: "exceeded_limit" };
  }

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
    if (!fixedLength.readable.locked) {
      await fixedLength.readable.cancel().catch(() => {});
    }
  }
  await pump;

  const storedComplete =
    !streamFailed &&
    !exceededLimit &&
    stored !== null &&
    stored.size === input.declaredLength &&
    countedBytes === input.declaredLength;

  if (!storedComplete) {
    return exceededLimit ? { status: "exceeded_limit" } : { status: "incomplete" };
  }
  return { status: "stored" };
}

export interface GetAttachmentDownloadInput {
  objectKey: string;
  filename: string;
  contentType: string;
  /** The part to send; without it, the whole file. */
  range?: ByteRange | null;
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
  const { range = null } = input;
  const object = await (range === null
    ? bucket.get(input.objectKey)
    : bucket.get(input.objectKey, { range }));
  if (object === null) {
    return null;
  }

  const inline = isInlinePreviewContentType(input.contentType);
  const headers = buildSandboxedDownloadHeaders({
    contentType: input.contentType,
    contentLength: range?.length ?? object.size,
    contentDisposition: attachmentContentDisposition(input.filename, inline),
    cacheControl: "private, no-store",
  });
  headers.set("accept-ranges", "bytes");
  if (range !== null) {
    headers.set(
      "content-range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
    );
  }
  return { body: object.body, headers };
}

export interface PutAvatarBytesInput {
  objectKey: string;
  bytes: Uint8Array;
  maxBytes?: number;
}

export type PutAvatarBytesResult =
  | { status: "stored" }
  | { status: "empty" }
  | { status: "exceeded_limit" }
  | { status: "failed" };

/**
 * Stores validated Avatar bytes (bounded at <= `maxBytes`, defaulting to 5 MiB)
 * into local R2 under an opaque key. Rejects empty or oversized inputs before
 * touching R2 and catches transport errors so callers can clean up reservations.
 */
export async function putAvatarBytes(
  bucket: Pick<AttachmentR2Bucket, "put">,
  input: PutAvatarBytesInput,
): Promise<PutAvatarBytesResult> {
  const maxBytes = input.maxBytes ?? MAX_AVATAR_BYTES;
  if (input.bytes.byteLength <= 0) {
    return { status: "empty" };
  }
  if (input.bytes.byteLength > maxBytes) {
    return { status: "exceeded_limit" };
  }
  try {
    const stored = await bucket.put(input.objectKey, input.bytes);
    if (stored === null || stored.size !== input.bytes.byteLength) {
      return { status: "failed" };
    }
    return { status: "stored" };
  } catch {
    return { status: "failed" };
  }
}

export interface GetAvatarDownloadInput {
  objectKey: string;
  contentType: string;
}

/**
 * Fetches the picture of a Link preview. Like an Attachment, the browser must
 * not keep it: it belongs to a Message that the Member can lose access to.
 */
export async function getLinkPreviewPicture(
  bucket: Pick<AttachmentR2Bucket, "get">,
  input: GetAvatarDownloadInput,
): Promise<AttachmentDownloadStream | null> {
  const object = await bucket.get(input.objectKey);
  return object === null
    ? null
    : {
        body: object.body,
        headers: buildSandboxedDownloadHeaders({
          contentType: input.contentType,
          contentLength: object.size,
          contentDisposition: "inline",
          cacheControl: "private, no-store",
        }),
      };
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

  const headers = buildSandboxedDownloadHeaders({
    contentType: input.contentType,
    contentLength: object.size,
    contentDisposition: "inline",
    cacheControl: "private, max-age=31536000, immutable",
  });
  return { body: object.body, headers };
}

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
  files: FilesBucket,
  objectKeys: readonly string[],
): Promise<AttachmentCleanupAttemptResult> {
  // The binding has `delete` at run time; only its type hides it.
  const bucket = files as unknown as Pick<AttachmentR2Bucket, "delete">;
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
