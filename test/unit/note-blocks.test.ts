import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Command } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";

import {
  backspace,
  blockAttrs,
  enter,
  indentBlocks,
  matchPrefix,
  parseLine,
  parseText,
  toHref,
  toMarkdownLine,
  toggleBlockType,
  type BlockAttrs,
} from "../../src/web/note-blocks";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    block: {
      content: "text*",
      attrs: { type: { default: "text" }, indent: { default: 0 }, checked: { default: false } },
    },
    text: {},
  },
});

/** Blocks written as ["type", "text", indent]; "|" marks the cursor. */
type Line = [BlockAttrs["type"], string, number?];

function stateOf(...lines: Line[]): EditorState {
  let cursor = 1;
  let size = 0;
  const blocks = lines.map(([type, text, indent = 0]) => {
    const at = text.indexOf("|");
    const plain = text.replace("|", "");
    if (at >= 0) {
      cursor = size + 1 + at;
    }
    const block = schema.nodes.block!.create(
      { type, indent },
      plain === "" ? null : schema.text(plain),
    );
    size += block.nodeSize;
    return block;
  });
  const state = EditorState.create({ schema, doc: schema.nodes.doc!.create(null, blocks) });
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, cursor)));
}

function after(state: EditorState, command: Command): Line[] {
  let next = state;
  command(state, (tr) => (next = state.apply(tr)));
  const lines: Line[] = [];
  next.doc.forEach((node, offset) => {
    const { type, indent } = blockAttrs(node);
    const at = next.selection.from - offset - 1;
    const text = node.textContent;
    lines.push([
      type,
      at >= 0 && at <= text.length ? `${text.slice(0, at)}|${text.slice(at)}` : text,
      ...(indent > 0 ? ([indent] as [number]) : ([] as unknown as [number])),
    ]);
  });
  return lines;
}

describe("Note blocks", () => {
  it.each<[string, Line[], Line[]]>([
    ["goes on with a list", [["todo", "one|"]], [["todo", "one"], ["todo", "|"]]],
    ["splits the text", [["bullet", "on|e", 1]], [["bullet", "on", 1], ["bullet", "|e", 1]]],
    ["ends a heading", [["heading1", "Title|"]], [["heading1", "Title"], ["text", "|"]]],
    ["makes room above a heading", [["heading1", "|Title"]], [["text", ""], ["heading1", "|Title"]]],
    ["moves an empty item out", [["bullet", "|", 1]], [["bullet", "|"]]],
    ["ends a list at an empty item", [["bullet", "|"]], [["text", "|"]]],
    ["adds a line to code", [["code", "a|"]], [["code", "a\n|"]]],
    ["leaves code at an empty last line", [["code", "a\n|"]], [["code", "a"], ["text", "|"]]],
  ])("Enter %s", (_name, before, expected) => {
    expect(after(stateOf(...before), enter)).toEqual(expected);
  });

  it("Backspace at the start undoes the type, then the indent, and then joins as usual", () => {
    const state = stateOf(["bullet", "|a", 1]);
    expect(after(state, backspace)).toEqual([["text", "|a", 1]]);
    expect(after(stateOf(["text", "|a", 1]), backspace)).toEqual([["text", "|a"]]);
    expect(backspace(stateOf(["text", "|a"]))).toBe(false);
    expect(backspace(stateOf(["bullet", "a|"]))).toBe(false);
  });

  it("changes type and indent in place, within limits", () => {
    expect(after(stateOf(["text", "a|"]), toggleBlockType("quote"))).toEqual([["quote", "a|"]]);
    expect(after(stateOf(["quote", "a|"]), toggleBlockType("quote"))).toEqual([["text", "a|"]]);
    expect(after(stateOf(["text", "a|", 6]), indentBlocks(1))).toEqual([["text", "a|", 6]]);
    expect(indentBlocks(-1)(stateOf(["text", "a|"]))).toBe(false);
  });

  it("treats attributes that another browser made up as plain text", () => {
    const node = schema.nodes.block!.create({ type: "<script>", indent: 1e9, checked: "yes" });
    expect(blockAttrs(node)).toEqual({ type: "text", indent: 6, checked: false });
    expect(blockAttrs(schema.nodes.block!.create({ indent: "x" })).indent).toBe(0);
  });

  it("reads Markdown and writes it back", () => {
    expect(matchPrefix("2024 was")).toBeNull();
    expect(matchPrefix("#hash")).toBeNull();
    for (const line of ["# a", "## a", "### a", "- a", "  - a", "1. a", "- [ ] a", "- [x] a", "> a", "a"]) {
      const { attrs, text } = parseLine(line);
      expect(text).toBe("a");
      expect(toMarkdownLine(attrs, text)).toBe(line);
    }
    expect(
      parseText("# Plan\r\n\r\n* one\n```js\nif (a) {\n\n  b\n}\n```\ntext\n").map(
        ({ attrs, text }) => [attrs.type, text],
      ),
    ).toEqual([
      ["heading1", "Plan"],
      ["bullet", "one"],
      ["code", "if (a) {\n\n  b\n}"],
      ["text", "text"],
    ]);
  });

  it("completes a typed link address", () => {
    expect(toHref(" example.com/a ")).toBe("https://example.com/a");
    expect(toHref("ada@example.com")).toBe("mailto:ada@example.com");
    expect(toHref("http://example.com")).toBe("http://example.com");
    expect(toHref("  ")).toBe("");
  });
});
