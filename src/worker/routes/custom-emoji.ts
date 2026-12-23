/** Routes of Custom emoji: every Member's to read and add. Whoever added one, or an Admin, removes it. */
import type {
  CustomEmojiListResponse,
  CustomEmojiResponse,
  RemoveCustomEmojiResponse,
} from "../../shared/api";
import {
  CUSTOM_EMOJI_MAX_BYTES,
  CUSTOM_EMOJI_MAX_COUNT,
  CUSTOM_EMOJI_MAX_SIDE,
  detectCustomEmojiContentType,
  isCustomEmojiSizeAllowed,
  validateCustomEmojiName,
  type CustomEmojiContentType,
} from "../../shared/custom-emoji";
import {
  activeMembershipRequiredResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";
import { getAvatarDownload } from "../storage/attachments";
import { workspaceStorageFullMessage } from "./attachments";
import { declaredPictureSize, storeReservedPicture, type PictureKind } from "./picture-upload";

const RATE_LIMITED = "Too many changes to Custom emoji. Try again later.";

const PICTURE: PictureKind<CustomEmojiContentType> = {
  label: "Custom emoji",
  code: "custom_emoji",
  maxBytes: CUSTOM_EMOJI_MAX_BYTES,
  tooLarge: "A picture can be at most 256 KB.",
  wrongKind: "Use a PNG, JPEG, WebP, or GIF picture.",
  detect: detectCustomEmojiContentType,
  problem: (bytes) =>
    isCustomEmojiSizeAllowed(bytes)
      ? null
      : `Use a picture that is at most ${CUSTOM_EMOJI_MAX_SIDE} pixels wide and high.`,
};

const notFoundResponse = (): Response =>
  errorResponse(404, "custom_emoji_not_found", "Custom emoji not found.");

const nameTakenResponse = (): Response =>
  errorResponse(409, "custom_emoji_name_taken", "An emoji with this name exists.", undefined, {
    name: "An emoji with this name exists.",
  });

const tooManyResponse = (): Response =>
  errorResponse(
    409,
    "too_many_custom_emoji",
    `A Workspace can have at most ${CUSTOM_EMOJI_MAX_COUNT} Custom emoji. Remove one first.`,
  );

/** GET /api/custom-emoji */
export async function handleCustomEmojiList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listCustomEmoji(auth.identity.user.id);
  if (result.status !== "ok") {
    return activeMembershipRequiredResponse();
  }
  const body: CustomEmojiListResponse = { customEmoji: result.customEmoji };
  return jsonResponse(body);
}

/** POST /api/custom-emoji?name=…, with the picture's bytes as the body. */
export async function handleCustomEmojiAdd({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const name = validateCustomEmojiName(new URL(request.url).searchParams.get("name"));
  if (!name.ok) {
    return validationErrorResponse({ name: name.message });
  }
  const size = declaredPictureSize(request, PICTURE);
  if (!size.ok) {
    return size.response;
  }
  const picture = {
    id: generateId("emj"),
    objectKey: generateId("emjobj"),
    userId: auth.identity.user.id,
  };
  const reservation = await workspace.beginCustomEmojiUpload({
    ...picture,
    name: name.value,
    byteSize: size.byteSize,
  });
  switch (reservation.status) {
    case "reserved":
      break;
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(reservation.retryAfterSeconds, RATE_LIMITED);
    case "name_taken":
      return nameTakenResponse();
    case "too_many":
      return tooManyResponse();
    case "too_many_pending":
      return errorResponse(
        429,
        "too_many_pending_uploads",
        "You already have too many pictures uploading. Wait a moment and try again.",
      );
    case "workspace_storage_quota_exceeded":
      return errorResponse(507, "workspace_storage_quota_exceeded", workspaceStorageFullMessage(env));
  }

  return storeReservedPicture(
    { request, files: env.FILES, workspace },
    PICTURE,
    picture,
    async (stored) => {
      const result = await workspace.addCustomEmoji({ ...picture, ...stored, name: name.value });
      switch (result.status) {
        case "forbidden":
          return activeMembershipRequiredResponse();
        case "expired":
          return errorResponse(
            409,
            "custom_emoji_upload_expired",
            "The upload took too long. Try again.",
          );
        case "name_taken":
          return nameTakenResponse();
        case "too_many":
          return tooManyResponse();
        case "ok": {
          const body: CustomEmojiResponse = { customEmoji: result.customEmoji };
          return jsonResponse(body, { status: 201 });
        }
      }
    },
  );
}

/** DELETE /api/custom-emoji/:emojiId */
export async function handleCustomEmojiRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly emojiId: string }>): Promise<Response> {
  const result = await workspace.removeCustomEmoji({
    userId: auth.identity.user.id,
    id: params.emojiId,
  });
  switch (result.status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rate_limited":
      return rateLimitedResponse(result.retryAfterSeconds, RATE_LIMITED);
    case "not_found":
      return notFoundResponse();
    case "not_allowed":
      return errorResponse(
        403,
        "custom_emoji_remove_forbidden",
        "Only an Admin or whoever added this emoji can remove it.",
      );
    case "ok": {
      const body: RemoveCustomEmojiResponse = { removedId: params.emojiId };
      return jsonResponse(body);
    }
  }
}

/** GET /api/custom-emoji/:emojiId: the picture. The browser may keep it, because an ID never gets another one. */
export async function handleCustomEmojiPicture({
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly emojiId: string }>): Promise<Response> {
  const resolved = await workspace.resolveCustomEmojiPicture({
    actingUserId: auth.identity.user.id,
    id: params.emojiId,
  });
  if (resolved.status === "forbidden") {
    return activeMembershipRequiredResponse();
  }
  const download =
    resolved.status === "ok" ? await getAvatarDownload(env.FILES, resolved) : null;
  return download === null
    ? notFoundResponse()
    : new Response(download.body, { status: 200, headers: download.headers });
}
