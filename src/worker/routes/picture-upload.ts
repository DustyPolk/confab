/** What the uploads of Avatars, Custom emoji, and previews of photos share: raw image bytes in the body, checked and stored. */
import { isPictureSizeAllowed, PICTURE_MAX_SIDE, pictureSize, type PictureSize } from "../../shared/picture-bytes";
import type { FilesBucket } from "../storage/attachments";
import { putAvatarBytes } from "../storage/attachments";
import { errorResponse, parseContentLengthHeader, readBoundedBytes } from "../http";
import type { Workspace } from "../workspace";

export interface PictureKind<ContentType extends string> {
  /** In messages, such as "Avatar". */
  readonly label: string;
  /** In error codes, such as "avatar". */
  readonly code: string;
  readonly maxBytes: number;
  readonly tooLarge: string;
  readonly wrongKind: string;
  /** Goes by the first bytes; null for a file of any other kind. */
  detect(bytes: Uint8Array): ContentType | null;
}

const TOO_MANY_PIXELS = `Use a picture that is at most ${PICTURE_MAX_SIDE} pixels wide and high.`;

type AnyKind = PictureKind<string>;

const invalid = ({ label }: AnyKind): Response =>
  errorResponse(400, "invalid_upload", `${label} upload is invalid.`);
const empty = ({ label, code }: AnyKind): Response =>
  errorResponse(400, `empty_${code}`, `${label} image is empty.`);
const tooLarge = ({ code, tooLarge: message }: AnyKind): Response =>
  errorResponse(413, `${code}_too_large`, message);

/**
 * The size to reserve, checked before the body is read. Without a declared
 * length (chunked) that is the most there can be.
 */
export function declaredPictureSize(
  request: Request,
  kind: AnyKind,
): { ok: true; byteSize: number } | { ok: false; response: Response } {
  const declared = parseContentLengthHeader(request.headers.get("content-length"));
  if (declared.status === "invalid") {
    return { ok: false, response: invalid(kind) };
  }
  if (declared.status === "absent") {
    return request.body === null
      ? { ok: false, response: empty(kind) }
      : { ok: true, byteSize: kind.maxBytes };
  }
  if (declared.bytes <= 0) {
    return { ok: false, response: empty(kind) };
  }
  if (declared.bytes > kind.maxBytes) {
    return { ok: false, response: tooLarge(kind) };
  }
  return request.body === null
    ? { ok: false, response: invalid(kind) }
    : { ok: true, byteSize: declared.bytes };
}

/**
 * Discards a failed upload's reservation, which queues its object for the
 * grace-delayed delete when bytes may have been written. If the Workspace
 * cannot be reached, the reservation expires on its own and queues the object
 * then; the Worker never deletes an R2 object itself.
 */
async function discard(
  workspace: DurableObjectStub<Workspace>,
  { id, userId }: ReservedPicture,
  objectWritten: boolean,
): Promise<void> {
  try {
    await workspace.discardPendingAvatar({ avatarId: id, userId, objectWritten });
  } catch {
    // The reservation expires through the maintenance sweep.
  }
}

export interface ReservedPicture {
  readonly id: string;
  readonly objectKey: string;
  readonly userId: string;
}

/**
 * Reads, checks, and stores the body of a reserved upload, then answers with
 * `commit`, which must take over the reservation or queue the object itself.
 */
export async function storeReservedPicture<ContentType extends string>(
  {
    request,
    files,
    workspace,
  }: { request: Request; files: FilesBucket; workspace: DurableObjectStub<Workspace> },
  kind: PictureKind<ContentType>,
  reserved: ReservedPicture,
  commit: (stored: { contentType: ContentType; byteSize: number } & PictureSize) => Promise<Response>,
): Promise<Response> {
  let objectWritten = false;
  const refuse = async (response: Response): Promise<Response> => {
    await discard(workspace, reserved, objectWritten);
    return response;
  };
  try {
    const read = await readBoundedBytes(request, kind.maxBytes);
    switch (read.status) {
      case "too_large":
        return await refuse(tooLarge(kind));
      case "empty":
        return await refuse(empty(kind));
      case "invalid":
        return await refuse(invalid(kind));
      case "ok":
        break;
    }
    const contentType = kind.detect(read.bytes);
    if (contentType === null) {
      return await refuse(errorResponse(422, `invalid_${kind.code}_image`, kind.wrongKind));
    }
    const size = pictureSize(read.bytes);
    if (size === null || !isPictureSizeAllowed(read.bytes)) {
      return await refuse(errorResponse(422, `invalid_${kind.code}_image`, TOO_MANY_PIXELS));
    }

    objectWritten = true;
    const { objectKey } = reserved;
    const put = await putAvatarBytes(files, { objectKey, bytes: read.bytes });
    if (put.status !== "stored") {
      return await refuse(
        errorResponse(
          500,
          `${kind.code}_storage_failed`,
          `Unable to store ${kind.label} image right now.`,
        ),
      );
    }
    return await commit({ contentType, byteSize: read.bytes.byteLength, ...size });
  } catch (error) {
    await discard(workspace, reserved, objectWritten);
    throw error;
  }
}
