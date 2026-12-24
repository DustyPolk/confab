/** Fetches a page that a Message links to, and its picture, within fixed limits (ADR-0018). */
import {
  detectCustomEmojiContentType as detectPictureType,
  type CustomEmojiContentType as PictureType,
} from "../../shared/custom-emoji";
import { mayMove, pictureSize, type PictureSize } from "../../shared/picture-bytes";
import type { ConfigEnv } from "../config";
import { fetchableAddress } from "./address";
import { summarizePage } from "./page";

const TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const PAGE_MAX_BYTES = 512 * 1024;
export const PREVIEW_PICTURE_MAX_BYTES = 2 * 1024 * 1024;
/** Every browser that shows the picture needs memory for all of its pixels. */
const PICTURE_MAX_SIDE = 4096;
/** Names no Workspace, and tells a site what the request is for. */
const USER_AGENT = "Mozilla/5.0 (compatible; ConfabLinkPreview/1.0)";

export interface PreviewPicture extends PictureSize {
  readonly bytes: Uint8Array;
  readonly contentType: PictureType;
}

export interface FetchedPreview {
  readonly title: string | null;
  readonly description: string | null;
  readonly picture: PreviewPicture | null;
}

/** `unreachable`: no answer came back. `no_preview`: the answer has nothing to show. */
export type FetchPreviewResult =
  | { readonly status: "ok"; readonly preview: FetchedPreview }
  | { readonly status: "unreachable" | "no_preview" };

/** Reads up to `maxBytes` after decompression. `whole` is false when there was more. */
async function readStart(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; whole: boolean }> {
  const reader = response.body?.getReader();
  const start = new Uint8Array(maxBytes);
  let length = 0;
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const room = maxBytes - length;
    start.set(value.subarray(0, room), length);
    length += Math.min(value.byteLength, room);
    if (value.byteLength > room) {
      await reader.cancel().catch(() => {});
      return { bytes: start, whole: false };
    }
  }
  return { bytes: start.subarray(0, length), whole: true };
}

/**
 * Follows redirects itself, so that each address is checked. Sends no cookies
 * and nothing that says who asks. Null for an address it must not contact, too
 * many redirects, or an answer that isn't a success. Throws when no answer comes back.
 */
async function get(
  start: URL,
  accept: string,
  env: ConfigEnv,
  signal: AbortSignal,
): Promise<{ response: Response; url: URL } | null> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(url, {
      headers: { accept, "accept-language": "en", "user-agent": USER_AGENT },
      redirect: "manual",
      signal,
    });
    if (response.ok) {
      return { response, url };
    }
    await response.body?.cancel();
    const location = response.headers.get("location");
    const next =
      response.status >= 300 && response.status < 400 && location !== null
        ? fetchableAddress(location, env, url)
        : null;
    if (next === null) {
      return null;
    }
    url = next;
  }
  return null;
}

async function readPicture(response: Response): Promise<PreviewPicture | null> {
  const { bytes, whole } = await readStart(response, PREVIEW_PICTURE_MAX_BYTES);
  const contentType = whole ? detectPictureType(bytes) : null;
  const size = contentType === null ? null : pictureSize(bytes);
  return contentType === null ||
    size === null ||
    Math.max(size.width, size.height) > PICTURE_MAX_SIDE ||
    mayMove(bytes)
    ? null
    : { bytes, contentType, width: size.width, height: size.height };
}

/** A page without its picture is still worth showing, so nothing that goes wrong here matters. */
async function fetchPicture(
  address: string | null,
  page: URL,
  env: ConfigEnv,
): Promise<PreviewPicture | null> {
  const url = address === null ? null : fetchableAddress(address, env, page);
  if (url === null) {
    return null;
  }
  try {
    const got = await get(url, "image/*", env, AbortSignal.timeout(TIMEOUT_MS));
    return got === null ? null : await readPicture(got.response);
  } catch {
    return null;
  }
}

export async function fetchPreview(link: string, env: ConfigEnv): Promise<FetchPreviewResult> {
  const start = fetchableAddress(link, env);
  if (start === null) {
    return { status: "no_preview" };
  }
  try {
    const got = await get(start, "text/html,image/*;q=0.8", env, AbortSignal.timeout(TIMEOUT_MS));
    if (got === null) {
      return { status: "no_preview" };
    }
    const { response, url } = got;
    const contentType = response.headers.get("content-type") ?? "";
    if (/^image\//i.test(contentType)) {
      const picture = await readPicture(response);
      return picture === null
        ? { status: "no_preview" }
        : { status: "ok", preview: { title: null, description: null, picture } };
    }
    if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
      await response.body?.cancel();
      return { status: "no_preview" };
    }
    const { bytes } = await readStart(response, PAGE_MAX_BYTES);
    const { title, description, picture } = await summarizePage(contentType, bytes);
    return title === null
      ? { status: "no_preview" }
      : {
          status: "ok",
          preview: { title, description, picture: await fetchPicture(picture, url, env) },
        };
  } catch {
    return { status: "unreachable" };
  }
}
