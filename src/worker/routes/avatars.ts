/**
 * Authenticated User Avatar upload, removal, and download endpoints.
 *
 * - `PUT /api/auth/me/avatar`: accepts a raw static raster image (PNG, JPEG, or
 *   WebP, <= 5 MiB), validates magic bytes on the server, enforces per-Member
 *   Avatar upload throttling and records a pre-write SQLite reservation before
 *   writing bytes to local R2 (`FILES`), promotes metadata on the signed-in
 *   User, awaits cleanup of any superseded object, and returns the refreshed
 *   `AuthSessionResponse`.
 * - `DELETE /api/auth/me/avatar`: clears the signed-in User's uploaded Avatar
 *   (reverting to generated initials), awaits cleanup of the removed object,
 *   and returns the refreshed `AuthSessionResponse`.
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
  rateLimitedResponse,
  readBoundedBytes,
  unauthenticatedResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import {
  deleteAttachmentObject,
  getAvatarDownload,
  putAvatarBytes,
} from "../storage/attachments";
import type { Workspace } from "../workspace";

function avatarNotFoundResponse(): Response {
  return errorResponse(404, "avatar_not_found", "Avatar not found.");
}

async function discardFailedAvatarUpload(
  workspace: DurableObjectStub<Workspace>,
  env: Env,
  avatarId: string,
  userId: string,
  objectKey: string,
): Promise<void> {
  try {
    await workspace.discardPendingAvatar({ avatarId, userId });
  } catch {
    try {
      await deleteAttachmentObject(env.FILES, objectKey);
    } catch {
      // Cleanup stays best-effort if both the DO and R2 are unavailable; the
      // pending_avatars row guarantees expiry cleanup through the DO alarm.
    }
  }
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

    const userId = auth.identity.user.id;
    const avatarId = generateId("avt");
    const objectKey = generateId("avtobj");

    // Reserve pending metadata and check per-Member throttling before writing
    // any bytes to R2 so interrupted uploads cannot leak permanent orphans.
    const reservation = await workspace.beginAvatarUpload({
      userId,
      avatarId,
      objectKey,
      contentType: detectedContentType,
      byteSize: read.bytes.byteLength,
    });
    if (reservation.status === "unauthenticated") {
      return unauthenticatedResponse();
    }
    if (reservation.status === "rate_limited") {
      return rateLimitedResponse(
        reservation.retryAfterSeconds,
        "Too many Avatar uploads. Please wait and try again.",
      );
    }

    const putResult = await putAvatarBytes(env.FILES, {
      objectKey,
      bytes: read.bytes,
    });
    if (putResult.status !== "stored") {
      await discardFailedAvatarUpload(workspace, env, avatarId, userId, objectKey);
      return errorResponse(
        500,
        "avatar_storage_failed",
        "Unable to store Avatar image right now.",
      );
    }

    let result;
    try {
      result = await workspace.setUserAvatar({
        userId,
        avatarId,
        objectKey,
        contentType: detectedContentType,
        byteSize: read.bytes.byteLength,
      });
    } catch (error) {
      await discardFailedAvatarUpload(workspace, env, avatarId, userId, objectKey);
      throw error;
    }

    if (result.status === "unauthenticated") {
      return unauthenticatedResponse();
    }
    if (result.status === "expired") {
      return errorResponse(
        409,
        "avatar_upload_expired",
        "Avatar upload expired before it completed. Please try again.",
      );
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
