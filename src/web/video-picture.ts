/**
 * The first picture of each video that was on screen, for the next time it is shown. Loading it again takes a
 * moment, in which the player is black. And while a swipe goes to another screen, an iPhone shows a copy of the
 * page, which has pictures in it but no videos.
 *
 * A picture is kept only as long as the Message in memory that it belongs to, and is never stored on the device.
 */
import type { Attachment } from "../shared/api";
import { canvasTellsTheTruth } from "./photo-preview";
import { previewSize } from "./photo-preview-size";

const pictures = new WeakMap<Attachment, string>();

export const keptPicture = (attachment: Attachment): string | undefined => pictures.get(attachment);

export function keepPicture(attachment: Attachment, picture: string): void {
  pictures.set(attachment, picture);
}

/** What `video` shows now, as the address of a picture that is ready to be drawn. Null when there is nothing to see. */
export async function pictureOf(video: HTMLVideoElement): Promise<string | null> {
  if (video.videoWidth === 0 || !canvasTellsTheTruth()) {
    return null;
  }
  const canvas = document.createElement("canvas");
  Object.assign(canvas, previewSize({ width: video.videoWidth, height: video.videoHeight }));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) {
    return null;
  }
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  if (isOneColor(context.getImageData(0, 0, canvas.width, canvas.height).data)) {
    return null;
  }
  const image = new Image();
  image.src = canvas.toDataURL("image/jpeg", 0.8);
  await image.decode();
  return image.src;
}

/** A browser that has no picture of the video yet draws nothing, or black. */
function isOneColor(pixels: Uint8ClampedArray): boolean {
  return pixels.every((value, index) => Math.abs(value - (pixels[index % 4] ?? 0)) <= 8);
}
