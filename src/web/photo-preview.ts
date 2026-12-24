/**
 * Makes the small picture that stands for a large photo in a Conversation, in the browser of whoever
 * sends it. Without one, everybody who opens the Conversation loads the whole photo.
 */
import { detectAvatarImageContentType } from "../shared/avatar";
import { ATTACHMENT_PREVIEW_MAX_BYTES } from "../shared/attachments";
import { mayMove } from "../shared/picture-bytes";
import { previewSize } from "./photo-preview-size";

/** A smaller file loads fast by itself. */
const WORTH_IT_BYTES = 100 * 1024;

/** Null when the photo is shown as it is: it is small, it moves, or this browser can't make a good preview of it. */
export function makePhotoPreview(photo: Blob): Promise<Blob | null> {
  // One at a time, because ten large photos drawn at once can take more memory than a phone has.
  const made = queue.then(() => draw(photo)).catch(() => null);
  queue = made;
  return made;
}

let queue: Promise<unknown> = Promise.resolve();

async function draw(photo: Blob): Promise<Blob | null> {
  if (photo.size <= WORTH_IT_BYTES) {
    return null;
  }
  const bytes = new Uint8Array(await photo.arrayBuffer());
  // This leaves out GIF, which mostly moves.
  if (detectAvatarImageContentType(bytes) === null || mayMove(bytes) || !canvasTellsTheTruth()) {
    return null;
  }
  const url = URL.createObjectURL(photo);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    Object.assign(canvas, previewSize({ width: image.naturalWidth, height: image.naturalHeight }));
    const context = canvas.getContext("2d");
    if (context === null) {
      return null;
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const preview = await encode(canvas, context);
    return preview !== null && preview.size <= Math.min(ATTACHMENT_PREVIEW_MAX_BYTES, photo.size / 2)
      ? preview
      : null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** As WebP, or where the browser can't write that (Safari), as JPEG, which has no transparency. */
async function encode(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D): Promise<Blob | null> {
  const as = (type: string): Promise<Blob | null> =>
    new Promise((resolve) => canvas.toBlob(resolve, type, 0.8));
  // A browser writes PNG when it can't write what it is asked for.
  const written = await as("image/webp");
  if (written === null || written.type === "image/webp") {
    return written;
  }
  return isOpaque(context.getImageData(0, 0, canvas.width, canvas.height).data) ? as("image/jpeg") : written;
}

function isOpaque(pixels: Uint8ClampedArray): boolean {
  for (let alpha = 3; alpha < pixels.length; alpha += 4) {
    if (pixels[alpha] !== 255) {
      return false;
    }
  }
  return true;
}

/**
 * Against tracking, some browsers (Firefox with `resistFingerprinting`) give noise in place of what was
 * drawn. Everybody would see that noise as the photo.
 */
function canvasTellsTheTruth(): boolean {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, { width: 16, height: 16 });
  const context = canvas.getContext("2d");
  if (context === null) {
    return false;
  }
  const color = [200, 100, 50, 255];
  context.fillStyle = "rgb(200 100 50)";
  context.fillRect(0, 0, 16, 16);
  return context
    .getImageData(0, 0, 16, 16)
    .data.every((value, index) => Math.abs(value - (color[index % 4] ?? 0)) <= 8);
}
