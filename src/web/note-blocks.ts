/**
 * The text of a Note as the editor sees it: a flat list of blocks.
 *
 * There is one kind of node, and what it is (a heading, a to-do) and how far it
 * is indented are attributes. This matters for writing together: Yjs can change
 * an attribute while someone else types in the block. With a node type per kind,
 * as editors usually have, turning a paragraph into a heading replaces the whole
 * paragraph and drops what others were typing in it.
 *
 * This module holds what blocks are and what the keys do with them, free of the
 * DOM. `note-schema.ts` connects it to the editor.
 */
import type { Node as DocNode, ResolvedPos } from "@tiptap/pm/model";
import type { Command, EditorState, Transaction } from "@tiptap/pm/state";

import { BLOCK_NAME } from "../shared/note-changes";

export const BLOCK_TYPES = [
  "text",
  "heading1",
  "heading2",
  "heading3",
  "bullet",
  "number",
  "todo",
  "quote",
  "code",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export interface BlockAttrs {
  type: BlockType;
  indent: number;
  /** Only means something for a to-do. */
  checked: boolean;
}

export const MAX_INDENT = 6;
export const PLAIN: BlockAttrs = { type: "text", indent: 0, checked: false };
const LIST_TYPES: ReadonlySet<BlockType> = new Set(["bullet", "number", "todo"]);

/** Attributes come from other Members' browsers, so nothing about them is certain. */
export function blockAttrs(node: DocNode): BlockAttrs {
  const { type, indent, checked } = node.attrs as Record<string, unknown>;
  return {
    type: BLOCK_TYPES.find((known) => known === type) ?? "text",
    indent: clampIndent(Number(indent)),
    checked: checked === true,
  };
}

export function clampIndent(indent: number): number {
  return Number.isInteger(indent) ? Math.min(Math.max(indent, 0), MAX_INDENT) : 0;
}

/** The block that the selection starts in, or null for a selection of something else. */
export function currentBlock(state: EditorState): BlockAttrs | null {
  const { parent } = state.selection.$from;
  return parent.type.name === BLOCK_NAME ? blockAttrs(parent) : null;
}

export function insideCode($pos: ResolvedPos): boolean {
  return $pos.parent.type.name === BLOCK_NAME && blockAttrs($pos.parent).type === "code";
}

/** Changes every block that the selection touches. */
export function updateBlocks(change: (attrs: BlockAttrs) => Partial<BlockAttrs>): Command {
  return (state, dispatch) => {
    const { tr } = state;
    const { from, to } = state.selection;
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === BLOCK_NAME) {
        const attrs = blockAttrs(node);
        const next = { ...attrs, ...change(attrs) };
        if (next.type !== "todo") {
          next.checked = false;
        }
        for (const key of ["type", "indent", "checked"] as const) {
          if (next[key] !== attrs[key]) {
            tr.setNodeAttribute(pos, key, next[key]);
          }
        }
        if (next.type === "code" && node.content.size > 0) {
          tr.removeMark(pos + 1, pos + 1 + node.content.size);
        }
      }
      return false;
    });
    if (!tr.docChanged) {
      return false;
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Makes the selected blocks `type`, or plain text again when they already are. */
export function toggleBlockType(type: BlockType): Command {
  return (state, dispatch) => {
    const active = currentBlock(state)?.type === type;
    return updateBlocks(() => ({ type: active ? "text" : type }))(state, dispatch);
  };
}

export function indentBlocks(by: 1 | -1): Command {
  return updateBlocks(({ indent }) => ({ indent: clampIndent(indent + by) }));
}

export const toggleChecked = updateBlocks(({ type, checked }) =>
  type === "todo" ? { checked: !checked } : {},
);

export function insertNewline(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  if (currentBlock(state) === null) {
    return false;
  }
  dispatch?.(state.tr.insertText("\n").scrollIntoView());
  return true;
}

/** Enter: a new block, or out of a list or code block when there is nothing more to add. */
export const enter: Command = (state, dispatch) => {
  const block = currentBlock(state);
  if (block === null) {
    return false;
  }
  const { $from, empty } = state.selection;
  const text = $from.parent.textContent;
  if (block.type === "code") {
    const leaving = empty && $from.parentOffset === text.length && text.endsWith("\n");
    if (!leaving) {
      return insertNewline(state, dispatch);
    }
    const tr = state.tr.delete($from.pos - 1, $from.pos);
    dispatch?.(tr.split(tr.selection.from, 1, [splitInto($from.parent, PLAIN)]).scrollIntoView());
    return true;
  }
  if (empty && text === "" && (block.type !== "text" || block.indent > 0)) {
    return updateBlocks(({ type, indent }) =>
      indent > 0 ? { indent: indent - 1 } : { type: type === "text" ? type : "text" },
    )(state, dispatch);
  }
  if (dispatch) {
    const tr = state.tr.deleteSelection();
    const at = tr.selection.$from;
    if (at.parent.type.name !== BLOCK_NAME) {
      return false;
    }
    const { type, indent } = blockAttrs(at.parent);
    const goesOn = LIST_TYPES.has(type) || (type === "quote" && at.parentOffset > 0);
    if (at.parentOffset === 0 && at.parent.content.size > 0) {
      // At the start, the new empty block goes above, and the text stays the block it is.
      tr.insert(
        at.before(),
        at.parent.type.create({ ...PLAIN, indent, type: goesOn ? type : "text" }),
      );
    } else {
      tr.split(at.pos, 1, [splitInto(at.parent, { ...PLAIN, indent, type: goesOn ? type : "text" })]);
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

function splitInto(node: DocNode, attrs: BlockAttrs): { type: DocNode["type"]; attrs: BlockAttrs } {
  return { type: node.type, attrs };
}

/** Backspace at the start of a block first undoes what makes it special. */
export const backspace: Command = (state, dispatch) => {
  const block = currentBlock(state);
  const { empty, $from } = state.selection;
  if (block === null || !empty || $from.parentOffset > 0) {
    return false;
  }
  if (block.type !== "text") {
    return updateBlocks(() => ({ type: "text" }))(state, dispatch);
  }
  return block.indent > 0 && indentBlocks(-1)(state, dispatch);
};

/** What Markdown at the start of a line stands for. */
const PREFIXES: ReadonlyArray<[RegExp, Partial<BlockAttrs>]> = [
  [/^# /, { type: "heading1" }],
  [/^## /, { type: "heading2" }],
  [/^### /, { type: "heading3" }],
  [/^(?:[-*+] )?\[ ?\] /, { type: "todo" }],
  [/^(?:[-*+] )?\[[xX]\] /, { type: "todo", checked: true }],
  [/^[-*+] /, { type: "bullet" }],
  [/^\d{1,3}[.)] /, { type: "number" }],
  [/^> /, { type: "quote" }],
  [/^``` /, { type: "code" }],
];

export function matchPrefix(text: string): { length: number; attrs: Partial<BlockAttrs> } | null {
  for (const [pattern, attrs] of PREFIXES) {
    const match = pattern.exec(text);
    if (match !== null) {
      return { length: match[0].length, attrs };
    }
  }
  return null;
}

/** Reads one line of plain text, for example from pasted Markdown. */
export function parseLine(line: string): { attrs: BlockAttrs; text: string } {
  const space = /^[ \t]*/.exec(line)![0];
  const rest = line.slice(space.length);
  // `parseLine("- ")` and `parseLine("-")` are the same empty item.
  const prefix = matchPrefix(rest) ?? matchPrefix(`${rest} `);
  if (prefix === null) {
    return { attrs: PLAIN, text: line };
  }
  const width = space.replaceAll("\t", "  ").length;
  const attrs = { ...PLAIN, ...prefix.attrs };
  return {
    attrs: LIST_TYPES.has(attrs.type)
      ? { ...attrs, indent: clampIndent(Math.floor(width / 2)) }
      : attrs,
    text: rest.slice(prefix.length),
  };
}

/** One block as a line of Markdown; the reverse of `parseLine`. */
export function toMarkdownLine(attrs: BlockAttrs, text: string): string {
  const marks: Record<BlockType, string> = {
    text: "",
    heading1: "# ",
    heading2: "## ",
    heading3: "### ",
    bullet: "- ",
    number: "1. ",
    todo: attrs.checked ? "- [x] " : "- [ ] ",
    quote: "> ",
    code: "",
  };
  return "  ".repeat(LIST_TYPES.has(attrs.type) ? attrs.indent : 0) + marks[attrs.type] + text;
}

/** Reads pasted lines. Everything between two ``` lines is one code block. */
export function parseText(text: string): Array<{ attrs: BlockAttrs; text: string }> {
  const blocks: Array<{ attrs: BlockAttrs; text: string }> = [];
  let code: string[] | null = null;
  const endCode = (): void => {
    if (code !== null) {
      blocks.push({ attrs: { ...PLAIN, type: "code" }, text: code.join("\n") });
      code = null;
    }
  };
  for (const line of text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")) {
    if (/^\s*```/.test(line)) {
      if (code === null) {
        code = [];
      } else {
        endCode();
      }
    } else if (code !== null) {
      (code as string[]).push(line);
    } else if (line.trim() !== "") {
      blocks.push(parseLine(line));
    }
  }
  endCode();
  return blocks;
}

/** What a typed address leads to; "example.com" means its website. */
export function toHref(text: string): string {
  const address = text.trim();
  if (address === "" || /^[a-z][a-z0-9+.-]*:/i.test(address) || /^[/#]/.test(address)) {
    return address;
  }
  return /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(address)
    ? `mailto:${address}`
    : `https://${address}`;
}
