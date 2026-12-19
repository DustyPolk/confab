import type {
  ContextMenuActionItem,
  ContextMenuItem,
  ContextMenuSeparatorItem,
} from "./types";

export const SEPARATOR: ContextMenuSeparatorItem = { kind: "separator" };

/** Builds an action item from its identity, label, and handler plus optional presentation flags. */
export function action(
  id: string,
  label: string,
  onSelect: () => void,
  options: Partial<Omit<ContextMenuActionItem, "kind" | "id" | "label" | "onSelect">> = {},
): ContextMenuActionItem {
  return { kind: "action", id, label, onSelect, ...options };
}

/**
 * Drops false entries and normalizes separators so builders can write groups
 * declaratively: no leading, trailing, or doubled separator survives, and a
 * group whose items were all omitted leaves no empty section behind.
 */
export function composeItems(
  entries: ReadonlyArray<ContextMenuItem | false | null | undefined>,
): ContextMenuItem[] {
  const result: ContextMenuItem[] = [];
  for (const entry of entries) {
    if (entry === false || entry === null || entry === undefined) {
      continue;
    }
    if (entry.kind === "separator") {
      const previous = result[result.length - 1];
      if (previous === undefined || previous.kind === "separator") {
        continue;
      }
    }
    result.push(entry);
  }
  while (result[result.length - 1]?.kind === "separator") {
    result.pop();
  }
  return result;
}

/** Item identifiers in display order, flattening submenus as `parent>child`; used by tests. */
export function itemIds(items: readonly ContextMenuItem[], prefix = ""): string[] {
  return items.flatMap((item) => {
    if (item.kind === "separator") {
      return [];
    }
    const id = `${prefix}${item.id}`;
    return item.kind === "submenu" ? [id, ...itemIds(item.items, `${id}>`)] : [id];
  });
}

/** True for items the keyboard can land on. */
export function isFocusable(item: ContextMenuItem): boolean {
  return item.kind === "submenu" || (item.kind === "action" && item.disabled !== true);
}
