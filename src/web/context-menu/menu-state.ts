import { isFocusable } from "./items";
import type { ContextMenuActionItem, ContextMenuItem, ContextMenuSubmenuItem } from "./types";

/** One open menu panel: the root menu, or a submenu opened from the previous level's active item. */
export interface MenuLevel {
  items: readonly ContextMenuItem[];
  /** Index of the highlighted item, or null before the keyboard or pointer has chosen one. */
  activeIndex: number | null;
}

/**
 * Keyboard-navigation state for an open menu. The last level owns keyboard
 * focus; earlier levels keep their `activeIndex` pointing at the submenu
 * parent that opened the next level.
 */
export interface MenuState {
  levels: readonly MenuLevel[];
}

export type MenuAction =
  | { type: "focus-next" }
  | { type: "focus-previous" }
  | { type: "focus-first" }
  | { type: "focus-last" }
  | { type: "typeahead"; key: string }
  | { type: "open-submenu" }
  | { type: "close-submenu" }
  | { type: "hover"; level: number; index: number };

export function initMenuState(
  items: readonly ContextMenuItem[],
  focusFirst: boolean,
): MenuState {
  const first = focusFirst ? firstFocusable(items) : null;
  return { levels: [{ items, activeIndex: first }] };
}

function firstFocusable(items: readonly ContextMenuItem[]): number | null {
  const index = items.findIndex(isFocusable);
  return index === -1 ? null : index;
}

function lastFocusable(items: readonly ContextMenuItem[]): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isFocusable(items[index]!)) {
      return index;
    }
  }
  return null;
}

function step(items: readonly ContextMenuItem[], from: number | null, delta: 1 | -1): number | null {
  if (!items.some(isFocusable)) {
    return null;
  }
  const count = items.length;
  let index = from ?? (delta === 1 ? -1 : count);
  for (let attempts = 0; attempts < count; attempts += 1) {
    index = (index + delta + count) % count;
    if (isFocusable(items[index]!)) {
      return index;
    }
  }
  return null;
}

/** Leading emoji, punctuation, and spaces are decoration; typeahead matches the first letter or digit after them. */
const LEADING_DECORATION = /^[^\p{L}\p{N}]+/u;

function typeaheadTextOf(item: ContextMenuItem): string | null {
  return item.kind === "separator" ? null : item.label.replace(LEADING_DECORATION, "");
}

function withLast(state: MenuState, change: (level: MenuLevel) => MenuLevel): MenuState {
  const last = state.levels.length - 1;
  const level = state.levels[last]!;
  const next = change(level);
  if (next === level) {
    return state;
  }
  return { levels: [...state.levels.slice(0, last), next] };
}

function moveTo(state: MenuState, index: number | null): MenuState {
  return withLast(state, (level) =>
    index === null || index === level.activeIndex ? level : { ...level, activeIndex: index },
  );
}

/** The highlighted item of the deepest open level, or null. */
export function activeItem(state: MenuState): ContextMenuItem | null {
  const level = state.levels[state.levels.length - 1]!;
  return level.activeIndex === null ? null : (level.items[level.activeIndex] ?? null);
}

/** The highlighted item when it is an enabled action, else null. */
export function activeAction(state: MenuState): ContextMenuActionItem | null {
  const item = activeItem(state);
  return item !== null && item.kind === "action" && item.disabled !== true ? item : null;
}

export function menuReducer(state: MenuState, action: MenuAction): MenuState {
  const level = state.levels[state.levels.length - 1]!;
  switch (action.type) {
    case "focus-next":
      return moveTo(state, step(level.items, level.activeIndex, 1));
    case "focus-previous":
      return moveTo(state, step(level.items, level.activeIndex, -1));
    case "focus-first":
      return moveTo(state, firstFocusable(level.items));
    case "focus-last":
      return moveTo(state, lastFocusable(level.items));
    case "typeahead": {
      const needle = action.key.toLowerCase();
      if (needle.length !== 1) {
        return state;
      }
      const count = level.items.length;
      const start = level.activeIndex ?? -1;
      for (let offset = 1; offset <= count; offset += 1) {
        const index = (start + offset) % count;
        const item = level.items[index]!;
        if (isFocusable(item) && typeaheadTextOf(item)?.toLowerCase().startsWith(needle) === true) {
          return moveTo(state, index);
        }
      }
      return state;
    }
    case "open-submenu": {
      const item = activeItem(state);
      if (item === null || item.kind !== "submenu") {
        return state;
      }
      return openSubmenu(state, item, true);
    }
    case "close-submenu":
      return state.levels.length > 1 ? { levels: state.levels.slice(0, -1) } : state;
    case "hover": {
      const target = state.levels[action.level];
      const item = target?.items[action.index];
      if (target === undefined || item === undefined || !isFocusable(item)) {
        return state;
      }
      const alreadyActive =
        target.activeIndex === action.index &&
        (item.kind === "submenu" || state.levels.length === action.level + 1);
      if (alreadyActive) {
        return state;
      }
      const trimmed = state.levels.slice(0, action.level + 1);
      const hovered: MenuLevel = { ...target, activeIndex: action.index };
      const base: MenuState = { levels: [...trimmed.slice(0, -1), hovered] };
      return item.kind === "submenu" ? openSubmenu(base, item, false) : base;
    }
  }
}

function openSubmenu(
  state: MenuState,
  item: ContextMenuSubmenuItem,
  focusFirst: boolean,
): MenuState {
  return {
    levels: [
      ...state.levels,
      { items: item.items, activeIndex: focusFirst ? firstFocusable(item.items) : null },
    ],
  };
}

/** True when the submenu parent at `levels[level].items[index]` currently has its submenu open. */
export function isSubmenuOpen(state: MenuState, level: number, index: number): boolean {
  return state.levels.length > level + 1 && state.levels[level]?.activeIndex === index;
}
