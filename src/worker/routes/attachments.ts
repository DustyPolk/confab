/**
 * Attachment upload and streaming download endpoints.
 *
 * `POST /api/attachments` accepts one raw file stream for an active Member,
 * requiring a `Content-Length`, a percent-encoded `X-Confab-Filename`
 * header, and a `Content-Type`. The declared length is bounded at 25 MB before
 * reading; the request stream is counted while piped through a
 * `FixedLengthStream` into R2 under an opaque random object key.
 *
 * `GET /api/attachments/:attachmentId` streams one attached Attachment to an
 * active Member who currently has access to its Conversation. Safe raster
 * images (PNG/JPEG/GIF/WebP) are inline; all other types, including SVG and
 * HTML, are served with `Content-Disposition: attachment`,
 * `X-Content-Type-Options: nosniff`, a sandboxing CSP, and no-store caching.
 * `PUT` and `GET /api/attachments/:attachmentId/preview` store and serve the
 * small picture that stands for a large photo, under the same rules.
 * One `Range` is answered with `206`, which audio and video players need.
 */
import type { AttachmentPreviewResponse, UploadAttachmentResponse } from "../../shared/api";
import {
  ATTACHMENT_COUNT_ERROR,
  ATTACHMENT_FILENAME_HEADER,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_PREVIEW_MAX_BYTES,
  ATTACHMENT_SIZE_ERROR,
  decodeAttachmentFilenameHeader,
  resolveByteRange,
  resolveUploadContentType,
  resolveVoiceDuration,
  VOICE_DURATION_HEADER,
} from "../../shared/attachments";
import { detectAvatarImageContentType, type AvatarContentType } from "../../shared/avatar";
import { resolveR2DeleteGraceSeconds } from "../config";
import type { AttachmentClaimError, MarkAttachmentStoredResult } from "../domain/attachments";
import type { Env } from "../env";
import {
  activeMembershipRequiredResponse,
  errorResponse,
  jsonResponse,
  parseContentLengthHeader,
  rateLimitedResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { wantsUploadAsCode } from "../http-security";
import { generateId } from "../security/tokens";
import {
  getAttachmentDownload,
  putAttachmentStream,
} from "../storage/attachments";
import type { Workspace } from "../workspace";
import { declaredPictureSize, storeReservedPicture, type PictureKind } from "./picture-upload";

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
    case "not_stored":
      return validationErrorResponse({
        attachmentIds: "One or more Attachments have not finished uploading. Remove them, upload them again, then send.",
      });
  }
}

/**
 * The message for an upload refused by the Workspace storage quota. Deleted
 * files keep their space for the R2 delete grace, so it says when that space
 * comes back.
 */
export function workspaceStorageFullMessage(env: Env): string {
  const hours = Math.max(1, Math.ceil(resolveR2DeleteGraceSeconds(env) / 3600));
  return `The Workspace storage quota has been reached. Files deleted in the last ${hours} ${hours === 1 ? "hour" : "hours"} still use space until they are removed, which frees it. Try again later, or ask an Admin.`;
}

/** One byte-identical not-found response for every unavailable Attachment. */
function attachmentNotFoundResponse(): Response {
  return errorResponse(404, "attachment_not_found", "Attachment not found.");
}

/**
 * Discards a failed upload's pending row, which queues its object for the
 * grace-delayed delete. If the Workspace cannot be reached, the pending row
 * expires on its own and queues the object then; the Worker never deletes an
 * R2 object itself.
 */
async function discardFailedUpload(
  workspace: DurableObjectStub<Workspace>,
  attachmentId: string,
  actingUserId: string,
): Promise<void> {
  try {
    await workspace.discardPendingAttachment({ attachmentId, actingUserId });
  } catch {
    // The pending row expires through the maintenance sweep.
  }
}

/** POST /api/attachments — streamed upload of one file as a pending Attachment. */
export async function handleAttachmentUpload({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const contentLength = parseContentLengthHeader(request.headers.get("content-length"));
  if (contentLength.status === "absent") {
    return errorResponse(
      400,
      "invalid_upload",
      "Content-Length is required for Attachment uploads.",
    );
  }
  if (contentLength.status === "invalid") {
    return errorResponse(400, "invalid_upload", "Content-Length is invalid.");
  }
  const declaredLength = contentLength.bytes;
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

  const voiceDuration = resolveVoiceDuration(
    request.headers.get(VOICE_DURATION_HEADER),
    contentType.value,
  );
  if (!voiceDuration.ok) {
    return errorResponse(400, "invalid_voice_duration", voiceDuration.message);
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
    voiceDurationMs: voiceDuration.value,
  });
  if (pending.status !== "created") {
    switch (pending.status) {
      case "forbidden":
        return activeMembershipRequiredResponse();
      case "rate_limited":
        return rateLimitedResponse(
          pending.retryAfterSeconds,
          "Too many Attachment uploads. Please wait and try again.",
        );
      case "pending_limit_exceeded":
        return errorResponse(
          413,
          "pending_attachment_limit_exceeded",
          "You have reached your pending Attachment limit. Send or remove pending Attachments before uploading more.",
        );
      case "workspace_quota_exceeded":
        return errorResponse(507, "attachment_quota_exceeded", workspaceStorageFullMessage(env));
    }
  }

  const putResult = await putAttachmentStream(env.FILES, {
    objectKey,
    body: requestBody,
    declaredLength,
    maxBytes: ATTACHMENT_MAX_BYTES,
  });

  if (putResult.status !== "stored") {
    await discardFailedUpload(workspace, attachmentId, actingUserId);
    if (putResult.status === "exceeded_limit") {
      return errorResponse(413, "attachment_too_large", ATTACHMENT_SIZE_ERROR);
    }
    return errorResponse(
      400,
      "invalid_upload",
      "Attachment upload was incomplete or malformed.",
    );
  }

  // Only now may a Message claim the Attachment: its bytes are in R2.
  let marked: MarkAttachmentStoredResult;
  try {
    marked = await workspace.markAttachmentStored({ attachmentId, actingUserId });
  } catch (error) {
    await discardFailedUpload(workspace, attachmentId, actingUserId);
    throw error;
  }
  if (marked.status === "not_found") {
    // The pending row expired or was discarded while the bytes streamed; its
    // object key was queued then, so the object is deleted after the grace.
    return errorResponse(409, "attachment_upload_expired", "Attachment upload expired before it completed. Upload the file again.");
  }

  const responseBody: UploadAttachmentResponse = {
    attachment: pending.attachment,
    expiresAt: pending.expiresAt,
  };
  return jsonResponse(responseBody, { status: 201 });
}

const PREVIEW: PictureKind<AvatarContentType> = {
  label: "Preview",
  code: "attachment_preview",
  maxBytes: ATTACHMENT_PREVIEW_MAX_BYTES,
  tooLarge: "A preview can be at most 256 KB.",
  wrongKind: "Use a PNG, JPEG, or WebP picture.",
  detect: detectAvatarImageContentType,
};

/**
 * PUT /api/attachments/:attachmentId/preview, with the small picture's bytes as the body. Only whoever
 * uploaded the photo can add it, once, and before the Message is sent.
 */
export async function handleAttachmentPreviewUpload({
  request,
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly attachmentId: string }>): Promise<Response> {
  const size = declaredPictureSize(request, PREVIEW);
  if (!size.ok) {
    return size.response;
  }
  const preview = {
    id: generateId("atp"),
    objectKey: generateId("atpobj"),
    attachmentId: params.attachmentId,
    userId: auth.identity.user.id,
  };
  const reservation = await workspace.beginAttachmentPreview({ ...preview, byteSize: size.byteSize });
  switch (reservation.status) {
    case "reserved":
      break;
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
      return attachmentNotFoundResponse();
    case "rate_limited":
      return rateLimitedResponse(
        reservation.retryAfterSeconds,
        "Too many Attachment uploads. Please wait and try again.",
      );
    case "too_many_pending":
      return errorResponse(
        429,
        "too_many_pending_uploads",
        "You already have too many pictures uploading. Wait a moment and try again.",
      );
    case "workspace_storage_quota_exceeded":
      return errorResponse(507, "attachment_quota_exceeded", workspaceStorageFullMessage(env));
  }
  return storeReservedPicture({ request, files: env.FILES, workspace }, PREVIEW, preview, async (stored) => {
    const result = await workspace.addAttachmentPreview({ ...preview, ...stored });
    if (result.status !== "added") {
      return attachmentNotFoundResponse();
    }
    const body: AttachmentPreviewResponse = { attachment: result.attachment };
    return jsonResponse(body, { status: 201 });
  });
}

/** GET /api/attachments/:attachmentId/preview — the small picture, for whoever may download the file. */
export async function handleAttachmentPreviewDownload(
  context: ApiAuthContext<{ readonly attachmentId: string }>,
): Promise<Response> {
  return downloadAttachment(context, true);
}

/** GET /api/attachments/:attachmentId — streams one attached Attachment. */
export async function handleAttachmentDownload(
  context: ApiAuthContext<{ readonly attachmentId: string }>,
): Promise<Response> {
  return downloadAttachment(context, false);
}

async function downloadAttachment(
  { request, env, auth, workspace, params }: ApiAuthContext<{ readonly attachmentId: string }>,
  preview: boolean,
): Promise<Response> {
  if (wantsUploadAsCode(request)) {
    return attachmentNotFoundResponse();
  }
  const resolved = await workspace.resolveAttachmentDownload({
    actingUserId: auth.identity.user.id,
    attachmentId: params.attachmentId,
    preview,
  });
  if (resolved.status !== "ok") {
    return attachmentNotFoundResponse();
  }

  // A file never changes, but nothing says so to the client, so `If-Range` can't match.
  const range = request.headers.has("if-range")
    ? null
    : resolveByteRange(request.headers.get("range"), resolved.byteSize);
  if (range === "unsatisfiable") {
    const refused = errorResponse(416, "range_not_satisfiable", "The file has no such part.");
    refused.headers.set("content-range", `bytes */${resolved.byteSize}`);
    return refused;
  }

  const download = await getAttachmentDownload(env.FILES, {
    objectKey: resolved.objectKey,
    filename: resolved.filename,
    contentType: resolved.contentType,
    range,
  });
  if (download === null) {
    return attachmentNotFoundResponse();
  }
  return new Response(download.body, {
    status: range === null ? 200 : 206,
    headers: download.headers,
  });
}
