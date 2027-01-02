/**
 * Blocks in the editor: how they look in the page, how HTML and Markdown from
 * elsewhere become blocks, and which keys do what.
 *
 * Any new node, mark, or attribute needs a higher `NOTE_FORMAT` and a place in `note-changes.ts`.
 */
import { Extension, InputRule, Node, type Editor, type Mark } from "@tiptap/core";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { Strike } from "@tiptap/extension-strike";
import { Text } from "@tiptap/extension-text";
import type { DOMOutputSpec, Node as DocNode, Slice } from "@tiptap/pm/model";
import { Plugin, TextSelection, type Command } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { BLOCK_NAME } from "../shared/note-changes";
import {
  BLOCK_TYPES,
  PLAIN,
  backspace,
  blockAttrs,
  clampIndent,
  enter,
  indentBlocks,
  insertNewline,
  insideCode,
  matchPrefix,
  parseText,
  toMarkdownLine,
  toggleBlockType,
  toggleChecked,
  updateBlocks,
  type BlockAttrs,
  type BlockType,
} from "./note-blocks";
import { NoteMenu } from "./note-menu";

function copyAsText(slice: Slice): string {
  const lines: string[] = [];
  slice.content.forEach((node) => {
    const text = node.textBetween(0, node.content.size);
    // Part of a single line is copied as just its text.
    lines.push(slice.content.childCount === 1 ? text : toMarkdownLine(blockAttrs(node), text));
  });
  return lines.join("\n");
}

function render(node: DocNode): DOMOutputSpec {
  const { type, indent, checked } = blockAttrs(node);
  const attrs = {
    class: `note-block note-block--${type}`,
    "data-note-block": type,
    "data-indent": String(indent),
  };
  const text = { "data-note-text": "" };
  switch (type) {
    case "heading1":
      return ["h1", { ...attrs, ...text }, 0];
    case "heading2":
      return ["h2", { ...attrs, ...text }, 0];
    case "heading3":
      return ["h3", { ...attrs, ...text }, 0];
    case "bullet":
      return ["ul", attrs, ["li", text, 0]];
    case "number":
      return ["ol", attrs, ["li", text, 0]];
    case "todo":
      return [
        "ul",
        { ...attrs, "data-checked": String(checked) },
        [
          "li",
          {},
          [
            "span",
            { class: "note-check", contenteditable: "false" },
            ["input", { type: "checkbox", "aria-label": "Done", ...(checked ? { checked: "" } : {}) }],
          ],
          ["div", text, 0],
        ],
      ];
    case "quote":
      return ["blockquote", { ...attrs, ...text }, 0];
    case "code":
      return ["pre", attrs, ["code", { ...text, spellcheck: "false" }, 0]];
    case "text":
      return ["p", { ...attrs, ...text }, 0];
  }
}

/** Attributes for HTML from elsewhere: a web page, a document, another editor. */
function readForeign(element: HTMLElement): BlockAttrs | false {
  const item = element.closest("li");
  if (item !== null) {
    const first = item.firstElementChild;
    if (element === item && first !== null && /^(P|H[1-6])$/.test(first.tagName)) {
      return false; // The paragraph inside becomes the block.
    }
    let depth = -1;
    for (let list = item.parentElement; list !== null; list = list.parentElement) {
      depth += list.tagName === "UL" || list.tagName === "OL" ? 1 : 0;
    }
    const box = item.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const own = box !== null && box.closest("li") === item ? box : null;
    return {
      type: own !== null ? "todo" : item.parentElement?.tagName === "OL" ? "number" : "bullet",
      indent: clampIndent(Math.max(depth, 0)),
      checked: own?.hasAttribute("checked") ?? false,
    };
  }
  const level = /^H([1-6])$/.exec(element.tagName);
  if (level !== null) {
    return { ...PLAIN, type: `heading${Math.min(Number(level[1]), 3)}` as BlockType };
  }
  if (element.tagName === "PRE") {
    return { ...PLAIN, type: "code" };
  }
  return { ...PLAIN, type: element.closest("blockquote") !== null ? "quote" : "text" };
}

const Doc = Node.create({ name: "doc", topNode: true, content: `${BLOCK_NAME}+` });

const Block = Node.create({
  name: BLOCK_NAME,
  content: "text*",
  marks: "_",
  // Line breaks inside a block are plain newlines.
  whitespace: "pre",
  defining: true,
  // Its keys come before those of the marks.
  priority: 1_050,

  addAttributes() {
    return {
      type: { default: PLAIN.type },
      indent: { default: PLAIN.indent },
      checked: { default: PLAIN.checked },
    };
  },

  parseHTML() {
    return [
      {
        tag: "[data-note-block]",
        priority: 100,
        preserveWhitespace: "full",
        contentElement: (dom) => (dom as HTMLElement).querySelector("[data-note-text]") ?? dom,
        getAttrs: (dom) => {
          const { noteBlock, indent, checked } = (dom as HTMLElement).dataset;
          return {
            type: BLOCK_TYPES.find((type) => type === noteBlock) ?? "text",
            indent: clampIndent(Number(indent)),
            checked: checked === "true",
          };
        },
      },
      { tag: "pre", preserveWhitespace: "full", getAttrs: (dom) => readForeign(dom as HTMLElement) },
      {
        tag: "p, li, h1, h2, h3, h4, h5, h6",
        preserveWhitespace: false,
        getAttrs: (dom) => readForeign(dom as HTMLElement),
      },
    ];
  },

  renderHTML: ({ node }) => render(node),

  addKeyboardShortcuts() {
    const run = (command: Command) => () => runCommand(this.editor, command);
    // Code has no formatting.
    const skipInCode = (): boolean => insideCode(this.editor.state.selection.$from);
    return {
      "Mod-b": skipInCode,
      "Mod-i": skipInCode,
      "Mod-e": skipInCode,
      "Mod-Shift-s": skipInCode,
      Enter: run(enter),
      "Shift-Enter": run(insertNewline),
      "Mod-Enter": run(toggleChecked),
      Backspace: run(backspace),
      // Tab never leaves the text by accident. Escape does it on purpose.
      Tab: () => runCommand(this.editor, indentBlocks(1)) || true,
      "Shift-Tab": () => runCommand(this.editor, indentBlocks(-1)) || true,
      Escape: () => this.editor.commands.blur(),
      "Mod-Alt-0": run(updateBlocks(() => ({ type: "text" }))),
      "Mod-Alt-1": run(toggleBlockType("heading1")),
      "Mod-Alt-2": run(toggleBlockType("heading2")),
      "Mod-Alt-3": run(toggleBlockType("heading3")),
      "Mod-Shift-7": run(toggleBlockType("number")),
      "Mod-Shift-8": run(toggleBlockType("bullet")),
      "Mod-Shift-9": run(toggleBlockType("todo")),
    };
  },

  addProseMirrorPlugins() {
    return [blockPlugin()];
  },
});

export function runCommand(editor: Editor, command: Command): boolean {
  return command(editor.state, editor.view.dispatch, editor.view);
}

/** Turns "- " and the like at the start of a block into what it stands for. */
function applyTypedPrefix(view: EditorView, from: number, to: number, typed: string): boolean {
  const $from = view.state.doc.resolve(from);
  if (typed !== " " || from !== to || $from.parent.type.name !== BLOCK_NAME) {
    return false;
  }
  const attrs = blockAttrs($from.parent);
  const before = $from.parent.textBetween(0, $from.parentOffset);
  const prefix = attrs.type === "code" ? null : matchPrefix(`${before} `);
  if (prefix === null || prefix.length !== before.length + 1) {
    return false;
  }
  const start = $from.start();
  const tr = view.state.tr.delete(start, from);
  const next = { ...attrs, checked: false, ...prefix.attrs };
  for (const key of ["type", "checked"] as const) {
    tr.setNodeAttribute(start - 1, key, next[key]);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

function blockPlugin(): Plugin {
  return new Plugin({
    props: {
      handleTextInput: applyTypedPrefix,

      handleDOMEvents: {
        mousedown: (_view, event) => {
          if (!isCheckbox(event.target)) {
            return false;
          }
          // The focus stays where it is: a tick neither opens nor closes the keyboard.
          event.preventDefault();
          return true;
        },
        click: (view, event) => {
          if (!isCheckbox(event.target)) {
            return false;
          }
          // The document decides whether it is checked, so the box itself must not toggle.
          event.preventDefault();
          const pos = view.posAtDOM(event.target.closest("[data-note-block]")!, 0) - 1;
          const node = view.state.doc.nodeAt(pos);
          if (view.editable && node?.type.name === BLOCK_NAME) {
            view.dispatch(view.state.tr.setNodeAttribute(pos, "checked", !blockAttrs(node).checked));
          }
          return true;
        },
      },

      handlePaste: (view, event) => {
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (text === "" || !insideCode(view.state.selection.$from)) {
          return false;
        }
        view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, "\n")).scrollIntoView());
        return true;
      },

      clipboardTextSerializer: copyAsText,

      // Shows which empty block the cursor is in. The words are in notes.css.
      decorations: (state) => {
        const { $from, empty } = state.selection;
        const { parent } = $from;
        if (!empty || parent.type.name !== BLOCK_NAME || parent.content.size > 0) {
          return null;
        }
        const only = state.doc.childCount === 1 ? " is-only" : "";
        return DecorationSet.create(state.doc, [
          Decoration.node($from.before(), $from.after(), { class: `is-empty${only}` }),
        ]);
      },
    },
  });
}

/** The box of a to-do, or the space around it that makes it easier to hit. */
function isCheckbox(target: EventTarget | null): target is Element {
  return target instanceof Element && target.closest(".note-check") !== null;
}

/** Pasted plain text, with Markdown lists and headings recognized. */
const PasteMarkdown = Extension.create({
  name: "pasteMarkdown",
  addProseMirrorPlugins() {
    const { schema } = this.editor;
    return [
      new Plugin({
        props: {
          handlePaste: (view, event, slice) => {
            const data = event.clipboardData;
            const text = data?.getData("text/plain") ?? "";
            if (data === null || data.getData("text/html") !== "" || !/\n/.test(text.trim())) {
              return false;
            }
            const blocks = parseText(text).map(({ attrs, text: line }) =>
              schema.nodes[BLOCK_NAME]!.create(attrs, line === "" ? null : schema.text(line)),
            );
            if (slice.size === 0 || blocks.length === 0) {
              return false;
            }
            const { tr } = view.state;
            tr.deleteSelection();
            const { $from } = tr.selection;
            if ($from.parent.type.name !== BLOCK_NAME) {
              return false;
            }
            if ($from.parent.content.size === 0) {
              tr.replaceWith($from.before(), $from.after(), blocks);
            } else {
              tr.insert($from.after(), blocks);
            }
            const end = tr.mapping.maps.at(-1)!;
            let last = 0;
            end.forEach((_from, _to, _start, newEnd) => (last = newEnd));
            tr.setSelection(TextSelection.near(tr.doc.resolve(last), -1));
            view.dispatch(tr.scrollIntoView().setMeta("paste", true));
            return true;
          },
        },
      }),
    ];
  },
});

/** Leaves text such as `__init__` alone in a code block. */
function notInCode(mark: Mark): Mark {
  return mark.extend({
    addInputRules() {
      return (this.parent?.() ?? []).map(
        (rule) =>
          new InputRule({
            find: rule.find,
            undoable: rule.undoable,
            handler: (props) =>
              insideCode(props.state.selection.$from) ? null : rule.handler(props),
          }),
      );
    },
  });
}

/** All that a Note can contain, and how it is written. */
export const EXTENSIONS = [
  Doc,
  Block,
  Text,
  NoteMenu,
  PasteMarkdown,
  notInCode(Bold),
  notInCode(Italic),
  notInCode(Strike),
  notInCode(Code),
  // Only the address is stored, so nobody can store other attributes for the link.
  Link.extend({ addAttributes: () => ({ href: { default: null } }) }).configure({
    defaultProtocol: "https",
    HTMLAttributes: { target: "_blank", rel: "noopener noreferrer nofollow" },
  }),
];
