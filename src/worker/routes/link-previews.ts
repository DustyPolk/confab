/** Routes of Link previews. The server adds them itself (`src/worker/link-preview/`). */
import {
  errorResponse,
  jsonResponse,
  messageAccessErrorResponse,
  rateLimitedResponse,
  type ApiAuthContext,
} from "../http";
import { wantsUploadAsCode } from "../http-security";
import { getLinkPreviewPicture } from "../storage/attachments";

/** DELETE /api/messages/:messageId/link-preview: the author takes the preview off, for everyone. */
export async function handleLinkPreviewRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly messageId: string }>): Promise<Response> {
  const result = await workspace.removeLinkPreview({
    actingUserId: auth.identity.user.id,
    messageId: params.messageId,
  });
  switch (result.status) {
    case "removed":
      return jsonResponse({});
    case "not_author":
      return errorResponse(
        403,
        "not_message_author",
        "Only the Message author can remove its Link preview.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Message edit attempts. Try again later.",
      );
    default:
      return messageAccessErrorResponse(result.status);
  }
}

const notFoundPreview = (): Response =>
  errorResponse(404, "link_preview_not_found", "Link preview not found.");

/** GET /api/link-previews/:previewId: its picture, for whoever can open the Conversation. */
export async function handleLinkPreviewPicture({
  request,
  env,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly previewId: string }>): Promise<Response> {
  if (wantsUploadAsCode(request)) {
    return notFoundPreview();
  }
  const resolved = await workspace.resolveLinkPreviewPicture({
    actingUserId: auth.identity.user.id,
    id: params.previewId,
  });
  const picture = resolved.status === "ok" ? await getLinkPreviewPicture(env.FILES, resolved) : null;
  return picture === null
    ? notFoundPreview()
    : new Response(picture.body, { status: 200, headers: picture.headers });
}
