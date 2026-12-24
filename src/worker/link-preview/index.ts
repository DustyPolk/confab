/** Entry point for the route handlers that send or edit a Message. */
import { previewedLink } from "../../shared/link-preview";
import type { Message } from "../../shared/api";
import type { Env } from "../env";
import { logLinkPreview } from "../logging";
import { generateId } from "../security/tokens";
import type { Workspace } from "../workspace";
import { putAvatarBytes as putPictureBytes } from "../storage/attachments";
import { areLinkPreviewsOn, fetchableAddress } from "./address";
import { fetchPreview, type PreviewPicture } from "./fetch";

/** Each one can hold a page and a picture in memory. A link beyond that gets no preview. */
const MAX_AT_ONCE = 8;
let running = 0;

/** What a sender needs: a route handler has it, and so has the Workspace Durable Object itself. */
interface Context {
  readonly env: Env;
  readonly ctx: Pick<ExecutionContext, "waitUntil">;
  readonly workspace: Pick<
    Workspace,
    | "wantsLinkPreview"
    | "addLinkPreview"
    | "reserveLinkPreviewPicture"
    | "discardPendingAvatar"
  >;
}

/**
 * Adds the preview of a Message's link after the response is sent. One that is
 * under way when workerd stops is lost, as a push is.
 */
export function previewLinkOf(context: Context, message: Message): void {
  const { ctx, env } = context;
  const url = message.linkPreview === null ? previewedLink(message.body) : null;
  if (!areLinkPreviewsOn(env) || url === null || fetchableAddress(url, env) === null) {
    return;
  }
  if (running >= MAX_AT_ONCE) {
    logLinkPreview("busy");
    return;
  }
  running += 1;
  ctx.waitUntil(
    addPreview(context, message, url)
      .catch(() => logLinkPreview("failed"))
      .finally(() => {
        running -= 1;
      }),
  );
}

async function addPreview(
  { env, workspace }: Context,
  { id: messageId, author }: Message,
  url: string,
): Promise<void> {
  if (!(await workspace.wantsLinkPreview({ messageId, url }))) {
    return;
  }
  const result = await fetchPreview(url, env);
  if (result.status !== "ok") {
    logLinkPreview(result.status);
    return;
  }
  const { title, description, picture } = result.preview;
  const id = generateId("lnk");
  const stored = picture === null ? null : await storePicture(env, workspace, id, author.id, picture);
  if (title === null && stored === null) {
    return;
  }
  const added = await workspace.addLinkPreview({
    id,
    messageId,
    userId: author.id,
    url,
    title,
    description,
    picture: stored,
  });
  logLinkPreview(added.status);
}

/** Null when it can't be stored, for example because the storage is full: the text shows without it. */
async function storePicture(
  env: Env,
  workspace: Context["workspace"],
  id: string,
  userId: string,
  { bytes, contentType, width, height }: PreviewPicture,
) {
  const objectKey = generateId("lnkobj");
  const byteSize = bytes.byteLength;
  const reservation = await workspace.reserveLinkPreviewPicture({ id, userId, objectKey, byteSize });
  if (reservation.status !== "reserved") {
    return null;
  }
  const put = await putPictureBytes(env.FILES, { objectKey, bytes });
  if (put.status !== "stored") {
    await workspace.discardPendingAvatar({ avatarId: id, userId, objectWritten: true });
    return null;
  }
  return { objectKey, byteSize, contentType, width, height };
}
