/**
 * Authenticated User Avatar upload, removal, and download endpoints.
 *
 * - `PUT /api/auth/me/avatar`: accepts a raw static raster image (PNG, JPEG, or
 *   WebP, <= 5 MiB), validates magic bytes on the server, stores bytes in local
 *   R2 (`FILES`), records metadata on the signed-in User, queues any replaced
 *   object for async cleanup, and returns the refreshed `AuthSessionResponse`.
 * - `DELETE /api/auth/me/avatar`: clears the signed-in User's uploaded Avatar
 *   (reverting to generated initials), queues the removed object for async
 *   cleanup, and returns the refreshed `AuthSessionResponse`.
 * - `GET /api/avatars/:avatarId`: serves an Avatar image only to authenticated
 *   active Workspace Members, with immutable private caching and sandboxed
 *   security headers.
 */
import {
  MAX_AVATAR_BYTES,
  detectAvatarImageContentType,
} from "../../shared/avatar";
import { toAuthSessionResponse } from "../auth/presentation";
import { buildSessionCookie } from "../auth/session";
import { resolveCookieSecure } from "../config";
import type { Env } from "../env";
import {
  applyBaselineSecurityHeaders,
  errorResponse,
  jsonResponse,
  unauthenticatedResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import {
  deleteAttachmentObject,
  getAvatarDownload,
  putAvatarBytes,
} from "../storage/attachments";

type ReadBoundedBytesResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "empty" }
  | { status: "too_large" }
  | { status: "invalid" };

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<ReadBoundedBytesResult> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      return { status: "invalid" };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared)) {
      return { status: "invalid" };
    }
    if (declared === 0) {
      return { status: "empty" };
    }
    if (declared > maxBytes) {
      return { status: "too_large" };
    }
  }

  const body = request.body;
  if (body === null) {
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
      chunks.push(value);
    }
  } catch {
    return { status: "invalid" };
  }

  if (totalBytes === 0) {
    return { status: "empty" };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", bytes: combined };
}

function avatarNotFoundResponse(): Response {
  return errorResponse(404, "avatar_not_found", "Avatar not found.");
}

/** PUT /api/auth/me/avatar — uploads and activates a new Avatar for the signed-in User. */
export function handleAvatarUpload(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const read = await readBoundedBytes(request, MAX_AVATAR_BYTES);
    if (read.status === "too_large") {
      return errorResponse(
        413,
        "avatar_too_large",
        "Avatar images must be 5 MB or smaller.",
      );
    }
    if (read.status === "empty") {
      return errorResponse(400, "empty_avatar", "Avatar image is empty.");
    }
    if (read.status === "invalid") {
      return errorResponse(400, "invalid_upload", "Avatar upload is invalid.");
    }

    const detectedContentType = detectAvatarImageContentType(read.bytes);
    if (detectedContentType === null) {
      return errorResponse(
        422,
        "invalid_avatar_image",
        "Upload a valid PNG, JPEG, or WebP image.",
      );
    }

    const avatarId = generateId("avt");
    const objectKey = generateId("avtobj");
    const stored = await putAvatarBytes(env.FILES, {
      objectKey,
      bytes: read.bytes,
    });
    if (!stored) {
      await deleteAttachmentObject(env.FILES, objectKey).catch(() => {});
      return errorResponse(
        500,
        "avatar_storage_failed",
        "Unable to store Avatar image right now.",
      );
    }

    let result;
    try {
      result = await workspace.setUserAvatar({
        userId: auth.identity.user.id,
        avatarId,
        objectKey,
        contentType: detectedContentType,
        byteSize: read.bytes.byteLength,
      });
    } catch (error) {
      await deleteAttachmentObject(env.FILES, objectKey).catch(() => {});
      throw error;
    }

    if (result.status !== "updated") {
      await deleteAttachmentObject(env.FILES, objectKey).catch(() => {});
      return unauthenticatedResponse();
    }

    return jsonResponse(toAuthSessionResponse(result.identity), {
      headers: {
        "set-cookie": buildSessionCookie(auth.sessionToken, {
          secure: resolveCookieSecure(env),
        }),
      },
    });
  });
}

/** DELETE /api/auth/me/avatar — removes the signed-in User's uploaded Avatar. */
export function handleAvatarRemove(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.removeUserAvatar({
      userId: auth.identity.user.id,
    });
    if (result.status !== "updated") {
      return unauthenticatedResponse();
    }

    return jsonResponse(toAuthSessionResponse(result.identity), {
      headers: {
        "set-cookie": buildSessionCookie(auth.sessionToken, {
          secure: resolveCookieSecure(env),
        }),
      },
    });
  });
}

/** GET /api/avatars/:avatarId — streams an Avatar image to authenticated active Members. */
export function handleAvatarDownload(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  avatarId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const resolved = await workspace.resolveAvatarDownload({
      actingUserId: auth.identity.user.id,
      avatarId,
    });
    if (resolved.status === "forbidden") {
      return unauthenticatedResponse();
    }
    if (resolved.status !== "ok") {
      return avatarNotFoundResponse();
    }

    const download = await getAvatarDownload(env.FILES, {
      objectKey: resolved.objectKey,
      contentType: resolved.contentType,
    });
    if (download === null) {
      return avatarNotFoundResponse();
    }
    applyBaselineSecurityHeaders(download.headers);
    return new Response(download.body, { status: 200, headers: download.headers });
  });
}
