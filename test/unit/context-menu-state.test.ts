import { describe, expect, it } from "vitest";

import { action, composeItems, itemIds, SEPARATOR } from "../../src/web/context-menu/items";
import {
  activeAction,
  activeItem,
  initMenuState,
  isSubmenuOpen,
  menuReducer,
  type MenuAction,
  type MenuState,
} from "../../src/web/context-menu/menu-state";
import type { ContextMenuItem } from "../../src/web/context-menu/types";

const noop = (): void => {};

function sample(): ContextMenuItem[] {
  return [
    action("reply", "Reply in thread", noop),
    action("copy", "Copy text", noop),
    SEPARATOR,
    action("pin", "Pin message", noop, { disabled: true }),
    {
      kind: "submenu",
      id: "react",
      label: "Add reaction",
      items: [action("thumbs", "Thumbs up", noop), action("more", "More…", noop)],
    },
    action("delete", "Delete", noop, { danger: true }),
  ];
}

function run(state: MenuState, ...actions: MenuAction[]): MenuState {
  return actions.reduce(menuReducer, state);
}

function activeId(state: MenuState): string | null {
  const item = activeItem(state);
  return item !== null && item.kind !== "separator" ? item.id : null;
}

describe("composeItems", () => {
  it("drops falsy entries and normalizes separators", () => {
    const items = composeItems([
      SEPARATOR,
      action("a", "A", noop),
      false,
      SEPARATOR,
      SEPARATOR,
      null,
      SEPARATOR,
      action("b", "B", noop),
      SEPARATOR,
    ]);
    expect(items.map((item) => item.kind)).toEqual(["action", "separator", "action"]);
  });

  it("flattens ids for assertions", () => {
    expect(itemIds(sample())).toEqual([
      "reply",
      "copy",
      "pin",
      "react",
      "react>thumbs",
      "react>more",
      "delete",
    ]);
  });
});

describe("menuReducer", () => {
  it("starts with nothing active for pointer opens and the first item for keyboard opens", () => {
    expect(activeItem(initMenuState(sample(), false))).toBeNull();
    expect(activeId(initMenuState(sample(), true))).toBe("reply");
  });

  it("moves with ArrowDown/ArrowUp, wraps, and skips separators and disabled items", () => {
    let state = initMenuState(sample(), true);
    state = run(state, { type: "focus-next" });
    expect(activeId(state)).toBe("copy");
    state = run(state, { type: "focus-next" });
    expect(activeId(state)).toBe("react");
    state = run(state, { type: "focus-next" }, { type: "focus-next" });
    expect(activeId(state)).toBe("reply");
    state = run(state, { type: "focus-previous" });
    expect(activeId(state)).toBe("delete");
  });

  it("jumps with Home and End", () => {
    const state = initMenuState(sample(), true);
    expect(activeId(run(state, { type: "focus-last" }))).toBe("delete");
    expect(activeId(run(state, { type: "focus-last" }, { type: "focus-first" }))).toBe("reply");
  });

  it("ArrowDown from nothing lands on the first enabled item and ArrowUp on the last", () => {
    const state = initMenuState(sample(), false);
    expect(activeId(run(state, { type: "focus-next" }))).toBe("reply");
    expect(activeId(run(state, { type: "focus-previous" }))).toBe("delete");
  });

  it("opens a submenu on the focused parent, focuses its first item, and closes it again", () => {
    let state = run(initMenuState(sample(), true), { type: "focus-last" }, { type: "focus-previous" });
    expect(activeId(state)).toBe("react");
    state = run(state, { type: "open-submenu" });
    expect(state.levels).toHaveLength(2);
    expect(isSubmenuOpen(state, 0, 4)).toBe(true);
    expect(activeId(state)).toBe("thumbs");
    state = run(state, { type: "focus-next" });
    expect(activeId(state)).toBe("more");
    state = run(state, { type: "close-submenu" });
    expect(state.levels).toHaveLength(1);
    expect(activeId(state)).toBe("react");
  });

  it("ignores open-submenu on a plain action and close-submenu on the root", () => {
    const state = initMenuState(sample(), true);
    expect(run(state, { type: "open-submenu" })).toBe(state);
    expect(run(state, { type: "close-submenu" })).toBe(state);
  });

  it("jumps by first letter, wrapping, and skips disabled matches", () => {
    const state = initMenuState(sample(), true);
    expect(activeId(run(state, { type: "typeahead", key: "d" }))).toBe("delete");
    expect(activeId(run(state, { type: "typeahead", key: "A" }))).toBe("react");
    expect(activeId(run(state, { type: "typeahead", key: "p" }))).toBe("reply");
    expect(run(state, { type: "typeahead", key: "z" })).toBe(state);
  });

  it("matches typeahead against the label without its leading emoji and spaces", () => {
    const reactions: ContextMenuItem[] = [
      action("up", "👍 Thumbs up", noop),
      action("heart", "❤️ Heart", noop),
      action("done", "✅ Done", noop),
      action("more", "More…", noop),
    ];
    const state = initMenuState(reactions, false);
    expect(activeId(run(state, { type: "typeahead", key: "t" }))).toBe("up");
    expect(activeId(run(state, { type: "typeahead", key: "h" }))).toBe("heart");
    expect(activeId(run(state, { type: "typeahead", key: "d" }))).toBe("done");
    expect(activeId(run(state, { type: "typeahead", key: "m" }))).toBe("more");
  });

  it("exposes the highlighted action only when it is enabled", () => {
    const state = initMenuState(sample(), true);
    expect(activeAction(state)?.id).toBe("reply");
    expect(activeAction(run(state, { type: "focus-last" }, { type: "focus-previous" }))).toBeNull();
  });

  it("hovering a submenu parent opens it without highlighting inside, and hovering another item closes it", () => {
    let state = run(initMenuState(sample(), false), { type: "hover", level: 0, index: 4 });
    expect(state.levels).toHaveLength(2);
    expect(state.levels[1]!.activeIndex).toBeNull();
    state = run(state, { type: "hover", level: 0, index: 1 });
    expect(state.levels).toHaveLength(1);
    expect(activeId(state)).toBe("copy");
  });

  it("ignores hover over disabled items and separators", () => {
    const state = initMenuState(sample(), false);
    expect(run(state, { type: "hover", level: 0, index: 3 })).toBe(state);
    expect(run(state, { type: "hover", level: 0, index: 2 })).toBe(state);
  });
});
