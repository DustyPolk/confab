/** Names of the glyphs a menu item can show; resolved to icon components by the menu surface. */
export type IconName =
  | "archive"
  | "at-sign"
  | "bell"
  | "bell-off"
  | "check"
  | "copy"
  | "download"
  | "expand"
  | "external-link"
  | "link"
  | "log-out"
  | "message"
  | "pencil"
  | "pin"
  | "bookmark"
  | "project"
  | "reply"
  | "shield"
  | "smile-plus"
  | "star"
  | "trash"
  | "user"
  | "users";

export interface ContextMenuActionItem {
  kind: "action";
  /** Stable identifier used by tests and analytics, unique among siblings. */
  id: string;
  label: string;
  icon?: IconName;
  /** Display-only hint such as "Shift+F10"; never bound by the menu itself. */
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  /**
   * When defined the item is a radio-style choice and renders `menuitemradio`
   * with this state (used by Notification preference choices).
   */
  checked?: boolean;
  onSelect: () => void;
}

export interface ContextMenuSeparatorItem {
  kind: "separator";
}

export interface ContextMenuSubmenuItem {
  kind: "submenu";
  id: string;
  label: string;
  icon?: IconName;
  items: ContextMenuItem[];
}

export type ContextMenuItem =
  | ContextMenuActionItem
  | ContextMenuSeparatorItem
  | ContextMenuSubmenuItem;

/** Whether the keyboard or a pointer opened the menu; keyboard opens focus the first item. */
export type ContextMenuOrigin = "pointer" | "keyboard";

export interface OpenContextMenuRequest {
  /** Viewport coordinates of the pointer, or of the focused element for keyboard opens. */
  x: number;
  y: number;
  items: readonly ContextMenuItem[];
  origin: ContextMenuOrigin;
  /** Element that regains focus when the menu closes. */
  restoreFocusTo: HTMLElement | null;
}
