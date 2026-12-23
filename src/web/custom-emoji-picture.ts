/** Makes a chosen file ready to be a Custom emoji, in the browser. */
import {
  CUSTOM_EMOJI_MAX_BYTES,
  CUSTOM_EMOJI_MAX_SIDE,
  detectCustomEmojiContentType,
  isCustomEmojiSizeAllowed,
} from "../shared/custom-emoji";
import { mayMove } from "../shared/picture-bytes";
import { stillPictureSize } from "./custom-emoji-state";

/** Says what is wrong with the file, for the person who chose it. */
export class UnusablePictureError extends Error {}

const UNREADABLE = "This picture could not be read. Try another one.";

/**
 * A moving picture is sent as it is, or refused when it is too large. A still one
 * is drawn again, at most 128 pixels wide and high. That also leaves out what a
 * photo says about where it was taken.
 */
export async function preparePicture(file: File): Promise<Blob> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = detectCustomEmojiContentType(bytes);
  if (contentType === null) {
    throw new UnusablePictureError("Choose a PNG, JPEG, WebP, or GIF picture.");
  }
  const original = new Blob([bytes], { type: contentType });
  const moves = mayMove(bytes);
  if (moves && bytes.byteLength > CUSTOM_EMOJI_MAX_BYTES) {
    throw new UnusablePictureError("A moving picture can have at most 256 KB. Choose a smaller one.");
  }
  if (moves && !isCustomEmojiSizeAllowed(bytes)) {
    throw new UnusablePictureError(
      `A moving picture can be at most ${CUSTOM_EMOJI_MAX_SIDE} pixels wide and high. Choose a smaller one.`,
    );
  }
  const url = URL.createObjectURL(original);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new UnusablePictureError(UNREADABLE);
    });
    if (moves) {
      return original;
    }
    const canvas = document.createElement("canvas");
    Object.assign(canvas, stillPictureSize(image.naturalWidth, image.naturalHeight));
    const context = canvas.getContext("2d");
    if (context !== null) {
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    }
    // As a PNG of this size it is always far below the limit.
    const drawn = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (context === null || drawn === null) {
      throw new UnusablePictureError(UNREADABLE);
    }
    return drawn;
  } finally {
    URL.revokeObjectURL(url);
  }
}
