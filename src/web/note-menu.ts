/** The menu that opens when a Member types "/" in a Note. */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isChangeOrigin } from "@tiptap/extension-collaboration";

import { blockAttrs, currentBlock, toggleBlockType, type BlockType } from "./note-blocks";

export interface NoteMenuItem {
  type: BlockType;
  label: string;
  /** Other words people look for. */
  words: string;
}

export const NOTE_MENU_ITEMS: readonly NoteMenuItem[] = [
  { type: "text", label: "Text", words: "paragraph plain" },
  { type: "heading1", label: "Heading 1", words: "h1 title" },
  { type: "heading2", label: "Heading 2", words: "h2" },
  { type: "heading3", label: "Heading 3", words: "h3" },
  { type: "bullet", label: "Bulleted list", words: "bullet ul unordered" },
  { type: "number", label: "Numbered list", words: "number ol ordered" },
  { type: "todo", label: "To-do list", words: "todo task checkbox" },
  { type: "quote", label: "Quote", words: "blockquote" },
  { type: "code", label: "Code", words: "code block pre" },
];

interface MenuState {
  open: boolean;
  index: number;
}

const CLOSED: MenuState = { open: false, index: 0 };
const menuKey = new PluginKey<MenuState>("noteMenu");

/** The "/" and what follows it up to the cursor, or null. */
function readQuery(state: EditorState): { from: number; to: number; query: string } | null {
  const { $from, empty } = state.selection;
  const block = currentBlock(state);
  if (!empty || block === null || block.type === "code") {
    return null;
  }
  const match = /(?:^|\s)\/([\w -]{0,20})$/.exec($from.parent.textBetween(0, $from.parentOffset));
  return match === null
    ? null
    : { from: $from.pos - match[1]!.length - 1, to: $from.pos, query: match[1]!.toLowerCase() };
}

export interface OpenNoteMenu {
  /** Document position of the "/". */
  from: number;
  items: readonly NoteMenuItem[];
  index: number;
}

export function readNoteMenu(state: EditorState): OpenNoteMenu | null {
  const menu = menuKey.getState(state) ?? CLOSED;
  const found = menu.open ? readQuery(state) : null;
  if (found === null) {
    return null;
  }
  const items = NOTE_MENU_ITEMS.filter(({ label, words }) =>
    `${label} ${words}`.toLowerCase().includes(found.query),
  );
  return items.length === 0
    ? null
    : { from: found.from, items, index: Math.min(menu.index, items.length - 1) };
}

/** Removes the "/" and what was typed after it, and makes the block `type`. */
export function chooseFromMenu(view: EditorView, type: BlockType): void {
  const found = readQuery(view.state);
  if (found === null) {
    return;
  }
  view.dispatch(view.state.tr.delete(found.from, found.to).setMeta(menuKey, CLOSED));
  if (blockAttrs(view.state.selection.$from.parent).type !== type) {
    toggleBlockType(type)(view.state, view.dispatch);
  }
  view.focus();
}

export const NoteMenu = Extension.create({
  name: "noteMenu",
  // Before the editor's own Enter, Tab, and Escape.
  priority: 1_100,
  addProseMirrorPlugins() {
    return [
      new Plugin<MenuState>({
        key: menuKey,
        state: {
          init: () => CLOSED,
          apply(tr, menu, before, after) {
            const set = tr.getMeta(menuKey) as MenuState | undefined;
            if (set !== undefined) {
              return set;
            }
            const found = readQuery(after);
            if (menu.open) {
              return found === null ? CLOSED : menu;
            }
            // Only a "/" typed just now opens it, not a cursor that comes by an old one.
            return tr.docChanged &&
              !isChangeOrigin(tr) &&
              found?.query === "" &&
              before.selection.empty &&
              after.selection.from === before.selection.from + 1
              ? { open: true, index: 0 }
              : CLOSED;
          },
        },
        props: {
          handleKeyDown(view, event) {
            const menu = readNoteMenu(view.state);
            if (menu === null) {
              return false;
            }
            const move = (index: number): boolean => {
              view.dispatch(view.state.tr.setMeta(menuKey, { open: true, index }));
              return true;
            };
            const { length } = menu.items;
            switch (event.key) {
              case "ArrowDown":
                return move((menu.index + 1) % length);
              case "ArrowUp":
                return move((menu.index + length - 1) % length);
              case "Enter":
              case "Tab":
                chooseFromMenu(view, menu.items[menu.index]!.type);
                return true;
              case "Escape":
                view.dispatch(view.state.tr.setMeta(menuKey, CLOSED));
                return true;
              default:
                return false;
            }
          },
          handleDOMEvents: {
            blur(view) {
              if (menuKey.getState(view.state)?.open === true) {
                view.dispatch(view.state.tr.setMeta(menuKey, CLOSED));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
