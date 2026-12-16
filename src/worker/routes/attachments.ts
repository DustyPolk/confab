/**
 * Attachment upload and streaming download endpoints.
 *
 * `POST /api/attachments` accepts one raw file stream for an active Member,
 * requiring a same-origin `Origin`, a `Content-Length`, a percent-encoded
 * `X-Team-Chat-Filename` header, and a `Content-Type`. The declared length is
 * bounded at 25 MB before reading; the request stream is counted while it is
 * piped through a `FixedLengthStream` into R2 under an opaque random object key,
 * so the file is never buffered whole in memory. Pending metadata is created
 * first (so an interrupted upload is already tracked by expiry cleanup) and
 * discarded on any streaming failure. Empty, malformed, missing-length,
 * oversized, and invalid-filename/type uploads are rejected before or during
 * the stream; file bytes and filenames are never logged.
 *
 * `GET /api/attachments/:attachmentId` streams one attached Attachment to an
 * active Member who currently has access to its Conversation. Pending, expired,
 * deleted, unknown, and inaccessible Attachments all receive the same generic
 * 404 so nothing leaks. Safe raster images (PNG/JPEG/GIF/WebP) are inline; all
 * other types, including SVG and HTML, are served with
 * `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, a
 * sandboxing CSP, and no-store caching. No public or presigned URLs exist.
 */
import {
  ATTACHMENT_COUNT_ERROR,
  ATTACHMENT_FILENAME_HEADER,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_SIZE_ERROR,
  attachmentContentDisposition,
  decodeAttachmentFilenameHeader,
  isInlinePreviewContentType,
  resolveUploadContentType,
} from "../../shared/attachments";
import type { UploadAttachmentResponse } from "../../shared/api";
import { rejectDisallowedOrigin } from "../auth/origin";
import { authenticateRequest } from "../auth/request";
import type { AttachmentClaimError } from "../domain/attachments";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, validationErrorResponse } from "../http";
import { generateId } from "../security/tokens";
import type { Workspace } from "../workspace";

const ALLOWED_COLLECTION_METHODS = "POST";
const ALLOWED_ITEM_METHODS = "GET";

/**
 * Maps a pending-Attachment claim failure from a Message send to one 422
 * `validation_failed` response with an `attachmentIds` field error. Foreign and
 * unknown IDs share one generic message; the uploader's own expired and
 * already-claimed Attachments receive specific messages.
 */
export function attachmentClaimErrorResponse(reason: AttachmentClaimError): Response {
  switch (reason) {
    case "too_many":
      return validationErrorResponse({ attachmentIds: ATTACHMENT_COUNT_ERROR });
    case "expired":
      return validationErrorResponse({
        attachmentIds: "One or more Attachments have expired. Upload the file again.",
      });
    case "already_claimed":
      return validationErrorResponse({
        attachmentIds: "One or more Attachments are already attached to another Message.",
      });
    case "unavailable":
      return validationErrorResponse({
        attachmentIds: "One or more Attachments are unavailable.",
      });
  }
}

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

/** One byte-identical not-found response for every unavailable Attachment. */
function attachmentNotFoundResponse(): Response {
  return errorResponse(404, "attachment_not_found", "Attachment not found.");
}

/**
 * Removes pending metadata and queues/deletes the R2 object after a failed
 * upload. The Workspace DO records the cleanup obligation; if the DO itself is
 * unreachable, the Worker makes one best-effort direct delete so bytes are not
 * left behind untracked.
 */
async function discardFailedUpload(
  workspace: DurableObjectStub<Workspace>,
  env: Env,
  attachmentId: string,
  actingUserId: string,
  objectKey: string,
): Promise<void> {
  try {
    await workspace.discardPendingAttachment({ attachmentId, actingUserId });
  } catch {
    try {
      await env.FILES.delete(objectKey);
    } catch {
      // Cleanup stays best-effort if both the DO and R2 are unavailable; the
      // pending row (if still present) expires through the maintenance sweep.
    }
  }
}

/**
 * POST /api/attachments
 *
 * Streamed upload of one file as a pending Attachment. See the module comment
 * for the protocol and rejection rules.
 */
export async function handleAttachmentsCollection(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_COLLECTION_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  // Content-Length is required so the stream can be bounded before reading and
  // written to R2 through a known-length stream without buffering the file.
  const declaredRaw = request.headers.get("content-length");
  if (declaredRaw === null) {
    return errorResponse(
      400,
      "invalid_upload",
      "Content-Length is required for Attachment uploads.",
    );
  }
  const declaredTrimmed = declaredRaw.trim();
  if (!/^[0-9]+$/.test(declaredTrimmed)) {
    return errorResponse(400, "invalid_upload", "Content-Length is invalid.");
  }
  const declaredLength = Number(declaredTrimmed);
  if (!Number.isSafeInteger(declaredLength)) {
    return errorResponse(400, "invalid_upload", "Content-Length is invalid.");
  }
  if (declaredLength <= 0) {
    return errorResponse(400, "empty_attachment", "Attachment is empty.");
  }
  if (declaredLength > ATTACHMENT_MAX_BYTES) {
    return errorResponse(413, "attachment_too_large", ATTACHMENT_SIZE_ERROR);
  }

  const filename = decodeAttachmentFilenameHeader(request.headers.get(ATTACHMENT_FILENAME_HEADER));
  if (!filename.ok) {
    return errorResponse(400, "invalid_filename", filename.message);
  }

  const contentType = resolveUploadContentType(request.headers.get("content-type"));
  if (!contentType.ok) {
    return errorResponse(400, "invalid_content_type", contentType.message);
  }

  const requestBody = request.body;
  if (requestBody === null) {
    return errorResponse(400, "invalid_upload", "Attachment upload is missing a request body.");
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const actingUserId = authentication.auth.identity.user.id;
  // Opaque IDs: the Attachment ID is independent of the filename, and the R2
  // object key is a separate random value that never leaves the Worker/DO.
  const attachmentId = generateId("att");
  const objectKey = generateId("obj");

  // Create pending metadata first so an interrupted upload is tracked by the
  // pending-expiry cleanup path even if this request never completes.
  const pending = await workspace.createPendingAttachment({
    id: attachmentId,
    uploaderId: actingUserId,
    objectKey,
    filename: filename.value,
    contentType: contentType.value,
    byteSize: declaredLength,
  });
  if (pending.status !== "created") {
    return forbiddenResponse();
  }

  let countedBytes = 0;
  let exceededLimit = false;
  let streamFailed = false;

  // A FixedLengthStream gives R2 a known-length readable stream while still
  // streaming chunk by chunk; the transform counts bytes so an honest stream
  // can never exceed the declared length or 25 MB, and a short stream fails the
  // fixed length write instead of storing a truncated file.
  const fixedLength = new FixedLengthStream(declaredLength);
  const pump = requestBody
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          countedBytes += chunk.byteLength;
          if (countedBytes > ATTACHMENT_MAX_BYTES || countedBytes > declaredLength) {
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

  let stored: R2Object | null = null;
  try {
    stored = await env.FILES.put(objectKey, fixedLength.readable);
  } catch {
    streamFailed = true;
  }
  await pump;

  const storedComplete =
    !streamFailed &&
    !exceededLimit &&
    stored !== null &&
    stored.size === declaredLength &&
    countedBytes === declaredLength &&
    declaredLength > 0;

  if (!storedComplete) {
    await discardFailedUpload(workspace, env, attachmentId, actingUserId, objectKey);
    if (exceededLimit) {
      return errorResponse(413, "attachment_too_large", ATTACHMENT_SIZE_ERROR);
    }
    return errorResponse(400, "invalid_upload", "Attachment upload was incomplete or malformed.");
  }

  const responseBody: UploadAttachmentResponse = {
    attachment: pending.attachment,
    expiresAt: pending.expiresAt,
  };
  return jsonResponse(responseBody, { status: 201 });
}

/**
 * GET /api/attachments/:attachmentId
 *
 * Streams one attached Attachment to a Member with current Conversation access.
 */
export async function handleAttachmentItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  attachmentId: string,
): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_ITEM_METHODS,
    });
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const resolved = await workspace.resolveAttachmentDownload({
    actingUserId: authentication.auth.identity.user.id,
    attachmentId,
  });
  if (resolved.status !== "ok") {
    return attachmentNotFoundResponse();
  }

  const object = await env.FILES.get(resolved.objectKey);
  if (object === null) {
    // Metadata exists but bytes are gone; treat as unavailable rather than
    // revealing storage state.
    return attachmentNotFoundResponse();
  }

  const inline = isInlinePreviewContentType(resolved.contentType);
  const headers = new Headers({
    "content-type": resolved.contentType,
    "content-length": String(object.size),
    "content-disposition": attachmentContentDisposition(resolved.filename, inline),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    // Defense in depth: even if a browser were tricked into rendering a
    // downloaded HTML/SVG response, scripts and subresources stay disabled.
    "content-security-policy": "default-src 'none'; sandbox",
  });
  return new Response(object.body, { status: 200, headers });
}
