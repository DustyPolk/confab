import type { AuthSessionResponse, Avatar } from "../../src/shared/api";
import { avatarImagePath } from "../../src/shared/avatar";
import { assertAuthSessionResponse } from "./contracts";
import type { HttpClient, HttpResponse } from "./http";

const MY_AVATAR_PATH = "/api/auth/me/avatar";

/** Valid 1x1 PNG (magic bytes + IHDR + IDAT + IEND). */
const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** The start of a 1x1 JPEG: a JFIF header and the frame that says its size, then EOI. */
const MINIMAL_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b,
  0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);

/** The start of a 1x1 WebP: "RIFF" + size + "WEBP" + "VP8 " + a key frame's header. */
const MINIMAL_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20, 0x0a, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x9d,
  0x01, 0x2a, 0x01, 0x00, 0x01, 0x00,
]);

/** Returns a fresh deterministic minimal 1x1 PNG byte buffer. */
export function minimalPngBytes(): Uint8Array {
  return MINIMAL_PNG.slice();
}

/** Returns a fresh deterministic minimal JPEG byte buffer. */
export function minimalJpegBytes(): Uint8Array {
  return MINIMAL_JPEG.slice();
}

/** Returns a fresh deterministic minimal WebP byte buffer. */
export function minimalWebpBytes(): Uint8Array {
  return MINIMAL_WEBP.slice();
}

/**
 * A GIF whose pixels are all one color, with a color table and a comment. Each
 * frame is [left, top, width, height]; one as large as the picture by default.
 */
export function gifBytes({
  width = 1,
  height = 1,
  frames = [[0, 0, width, height]],
  comment = "",
}: {
  width?: number;
  height?: number;
  frames?: [number, number, number, number][];
  comment?: string;
}): Uint8Array {
  const text = new TextEncoder();
  const size = (value: number): number[] => [value & 0xff, value >> 8];
  return new Uint8Array([
    ...text.encode("GIF89a"),
    ...size(width),
    ...size(height),
    ...[0x80, 0, 0, 255, 0, 0, 0, 0, 0],
    ...(comment === "" ? [] : [0x21, 0xfe, comment.length, ...text.encode(comment), 0]),
    ...frames.flatMap((frame) => [
      ...[0x21, 0xf9, 4, 0, 10, 0, 0, 0],
      ...[0x2c, ...frame.flatMap(size), 0],
      ...[2, 2, 0x44, 1, 0],
    ]),
    0x3b,
  ]);
}

/** Builds the authenticated API path for downloading one Avatar by ID. */
export function avatarPath(avatarId: string): string {
  return avatarImagePath(avatarId);
}

export interface PutAvatarOptions {
  bytes: Uint8Array;
  /** Optional `Content-Type` header (the server validates magic bytes). */
  contentType?: string;
  /** Overrides the Origin header; null omits it even for PUT. */
  origin?: string | null;
  /** Extra headers for negative tests. */
  headers?: Record<string, string>;
}

/**
 * Uploads raw bytes to `PUT /api/auth/me/avatar`; returns the raw response for
 * negative tests (size limits, spoofed types, CSRF, auth).
 */
export function putAvatar(client: HttpClient, options: PutAvatarOptions): Promise<HttpResponse> {
  const headers: Record<string, string> = {};
  if (options.contentType !== undefined) {
    headers["content-type"] = options.contentType;
  }
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name] = value;
  }
  return client.put(MY_AVATAR_PATH, {
    body: options.bytes,
    headers,
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface UploadAvatarResult {
  response: HttpResponse;
  session: AuthSessionResponse;
  avatar: Avatar;
  imageUrl: string;
}

/**
 * Uploads an Avatar as a fixture, validates the returned AuthSessionResponse
 * and Avatar contract, and fails loudly unless the server answers 200 with a
 * non-null `/api/avatars/:id` imageUrl.
 */
export async function uploadAvatar(
  client: HttpClient,
  options: PutAvatarOptions,
): Promise<UploadAvatarResult> {
  const response = await putAvatar(client, options);
  if (response.status !== 200) {
    throw new Error(`Avatar upload failed with HTTP ${response.status}: ${response.bodyText}`);
  }
  const session = assertAuthSessionResponse(response, response.json());
  if (session.user.avatar.imageUrl === null) {
    throw new Error(`Avatar upload response returned null imageUrl: ${response.bodyText}`);
  }
  return {
    response,
    session,
    avatar: session.user.avatar,
    imageUrl: session.user.avatar.imageUrl,
  };
}

/**
 * Downloads an Avatar through `GET /api/avatars/:avatarId`. Accepts either a
 * full `/api/avatars/...` path (such as `avatar.imageUrl`) or a raw Avatar ID.
 */
export function downloadAvatar(
  client: HttpClient,
  pathOrId: string,
  options: { signal?: AbortSignal } = {},
): Promise<HttpResponse> {
  const target = pathOrId.startsWith("/") ? pathOrId : avatarPath(pathOrId);
  return client.get(target, { signal: options.signal });
}

/** Sends `DELETE /api/auth/me/avatar`; returns the raw response for negative tests. */
export function requestRemoveAvatar(
  client: HttpClient,
  options: { origin?: string | null } = {},
): Promise<HttpResponse> {
  return client.delete(MY_AVATAR_PATH, {
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
  });
}

export interface RemoveAvatarResult {
  response: HttpResponse;
  session: AuthSessionResponse;
  avatar: Avatar;
}

/**
 * Removes the acting User's uploaded Avatar as a fixture, validating that the
 * returned session reverts `avatar.imageUrl` to `null`.
 */
export async function removeAvatar(
  client: HttpClient,
  options: { origin?: string | null } = {},
): Promise<RemoveAvatarResult> {
  const response = await requestRemoveAvatar(client, options);
  if (response.status !== 200) {
    throw new Error(`Avatar removal failed with HTTP ${response.status}: ${response.bodyText}`);
  }
  const session = assertAuthSessionResponse(response, response.json());
  if (session.user.avatar.imageUrl !== null) {
    throw new Error(`Avatar removal response kept imageUrl: ${response.bodyText}`);
  }
  return {
    response,
    session,
    avatar: session.user.avatar,
  };
}
