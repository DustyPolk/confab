/** How large the preview of a photo is, and how large it is shown. */
import type { PictureSize } from "../shared/picture-bytes";

/** What an image in a Conversation takes at most, as in `.attachment-image-element`. */
const SHOWN = { width: 400, height: 280 };
/** Most screens have two pixels for each one of the layout. */
const PIXEL_RATIO = 2;
function fitInto(size: PictureSize, box: PictureSize): PictureSize {
  const scale = Math.min(1, box.width / size.width, box.height / size.height);
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

export const previewSize = (photo: PictureSize): PictureSize =>
  fitInto(photo, { width: SHOWN.width * PIXEL_RATIO, height: SHOWN.height * PIXEL_RATIO });

/** The place that a preview takes, known before it is loaded. */
export const shownSize = (preview: PictureSize): PictureSize => fitInto(preview, SHOWN);
