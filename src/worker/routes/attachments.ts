/**
 * Attachment upload and streaming download endpoints.
 *
 * `POST /api/attachments` accepts one raw file stream for an active Member,
 * requiring a `Content-Length`, a percent-encoded `X-Team-Chat-Filename`
 * header, and a `Content-Type`. The declared length is bounded at 25 MB before
 * reading; the request stream is counted while piped through a
 * `FixedLengthStream` into R2 under an opaque random object key.
 *
 * `GET /api/attachments/:attachmentId` streams one attached Attachment to an
 * active Member who currently has access to its Conversation. Safe raster
 * images (PNG/JPEG/GIF/WebP) are inline; all other types, including SVG and
 * HTML, are served with `Content-Disposition: attachment`,
 * `X-Content-Type-Options: nosniff`, a sandboxing CSP, and no-store caching.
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
import type { AttachmentClaimError } from "../domain/attachments";
import type { Env } from "../env";
import {
  activeMembershipRequiredResponse,
  applyBaselineSecurityHeaders,
  errorResponse,
  jsonResponse,
  validationErrorResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import type { Workspace } from "../workspace";

/**
 * Maps a pending-Attachment claim failure from a Message send to one 422
 * `validation_failed` response with an `attachmentIds` field error.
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

/** One byte-identical not-found response for every unavailable Attachment. */
function attachmentNotFoundResponse(): Response {
  return errorResponse(404, "attachment_not_found", "Attachment not found.");
}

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

/** POST /api/attachments — streamed upload of one file as a pending Attachment. */
export function handleAttachmentUpload(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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

    const filename = decodeAttachmentFilenameHeader(
      request.headers.get(ATTACHMENT_FILENAME_HEADER),
    );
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

    const actingUserId = auth.identity.user.id;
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
      return activeMembershipRequiredResponse();
    }

    let countedBytes = 0;
    let exceededLimit = false;
    let streamFailed = false;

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
      return errorResponse(
        400,
        "invalid_upload",
        "Attachment upload was incomplete or malformed.",
      );
    }

    const responseBody: UploadAttachmentResponse = {
      attachment: pending.attachment,
      expiresAt: pending.expiresAt,
    };
    return jsonResponse(responseBody, { status: 201 });
  });
}

/** GET /api/attachments/:attachmentId — streams one attached Attachment. */
export function handleAttachmentDownload(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  attachmentId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const resolved = await workspace.resolveAttachmentDownload({
      actingUserId: auth.identity.user.id,
      attachmentId,
    });
    if (resolved.status !== "ok") {
      return attachmentNotFoundResponse();
    }

    const object = await env.FILES.get(resolved.objectKey);
    if (object === null) {
      return attachmentNotFoundResponse();
    }

    const inline = isInlinePreviewContentType(resolved.contentType);
    const headers = new Headers({
      "content-type": resolved.contentType,
      "content-length": String(object.size),
      "content-disposition": attachmentContentDisposition(resolved.filename, inline),
      "cache-control": "private, no-store",
      // Defense in depth: even if a browser were tricked into rendering a
      // downloaded HTML/SVG response, scripts and subresources stay disabled.
      "content-security-policy": "default-src 'none'; sandbox",
    });
    applyBaselineSecurityHeaders(headers);
    return new Response(object.body, { status: 200, headers });
  });
}
