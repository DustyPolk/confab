import { action, composeItems } from "../items";
import type { ContextMenuItem } from "../types";

export interface AttachmentMenuContext {
  /** True for a loaded inline image, which the Lightbox can show. */
  canOpenLightbox: boolean;
  actions: {
    openLightbox: () => void;
    download: () => void;
    copyLink: () => void;
  };
}

/** Context menu for an Attachment card or image. */
export function buildAttachmentMenu(context: AttachmentMenuContext): ContextMenuItem[] {
  return composeItems([
    context.canOpenLightbox &&
      action("open-attachment", "Open image", context.actions.openLightbox, { icon: "expand" }),
    action("download-attachment", "Download", context.actions.download, { icon: "download" }),
    action("copy-attachment-link", "Copy link", context.actions.copyLink, { icon: "link" }),
  ]);
}
