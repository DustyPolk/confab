import { action, composeItems } from "../items";
import type { ContextMenuItem } from "../types";

export interface LinkMenuContext {
  href: string;
  actions: {
    openInNewTab: () => void;
    copyAddress: () => void;
  };
}

/** Context menu for a link inside a Message body; it replaces the Message menu on links. */
export function buildLinkMenu(context: LinkMenuContext): ContextMenuItem[] {
  return composeItems([
    action("open-link", "Open link in new tab", context.actions.openInNewTab, {
      icon: "external-link",
    }),
    action("copy-link-address", "Copy link address", context.actions.copyAddress, { icon: "copy" }),
  ]);
}
