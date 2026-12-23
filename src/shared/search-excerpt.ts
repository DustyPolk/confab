/**
 * One-line Search result excerpts built from the parsed Markdown AST.
 *
 * The excerpt is cut on the AST, never on source text, so every wrapper
 * (bold, italic, strike, link) stays balanced and no stray `**`, backtick, or
 * half link reaches the screen. Block structure is flattened deliberately:
 * - paragraphs and line breaks become a single space;
 * - a fenced code block becomes one inline code span holding its code with
 *   whitespace collapsed;
 * - a blockquote becomes its flattened content (the `>` marker is dropped);
 * - a list becomes its items, each behind its bullet or number.
 *
 * A body whose Markdown renders no visible text (only backticks, say, or
 * `~~`) is shown as its source text instead, so a result is never blank.
 *
 * A Custom emoji stays the text it was typed as, so its name can be marked too.
 *
 * Match positions are found in the visible text, so Markdown syntax never
 * shifts the window. The window holds at most `maxLength` visible UTF-16 units
 * and is marked with "…" at each cut end (the ellipses are extra).
 */
import { computeHighlightRanges, SEARCH_BODY_EXCERPT_LENGTH, type SearchTerm } from "./search";
import { parseMarkdown, type BlockNode, type InlineNode } from "./markdown";

/** Longest run of characters the window may move to land on a word boundary. */
const WORD_SNAP_LIMIT = 24;
const ELLIPSIS = "…";

function flattenBlocks(blocks: readonly BlockNode[], out: InlineNode[]): void {
  for (const block of blocks) {
    if (out.length > 0) {
      out.push({ type: "text", text: " " });
    }
    switch (block.type) {
      case "paragraph":
        out.push(...block.children);
        break;
      case "code-block":
        out.push({ type: "code", text: block.code });
        break;
      case "blockquote":
        flattenBlocks(block.children, out);
        break;
      case "list":
        block.items.forEach((item, index) => {
          const marker = block.ordered ? `${block.start + index}.` : "•";
          out.push({ type: "text", text: ` ${marker} ` }, ...item.children);
          flattenBlocks(item.lists, out);
        });
        break;
    }
  }
}

/** Puts `:name:` back into the text around it, so a match may reach across it. */
function emojiAsText(nodes: readonly InlineNode[]): InlineNode[] {
  const result: InlineNode[] = [];
  for (const node of nodes) {
    const last = result.at(-1);
    if (node.type !== "emoji" && node.type !== "text") {
      result.push("children" in node ? { ...node, children: emojiAsText(node.children) } : node);
    } else if (last?.type === "text") {
      last.text += node.text;
    } else {
      result.push({ type: "text", text: node.text });
    }
  }
  return result;
}

interface CollapseState {
  previousWasSpace: boolean;
}

/** Collapses all whitespace runs (across node boundaries) to single spaces and drops empty nodes. */
function collapseWhitespace(nodes: readonly InlineNode[], state: CollapseState): InlineNode[] {
  const result: InlineNode[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "strong":
      case "em":
      case "strike":
      case "link": {
        const children = collapseWhitespace(node.children, state);
        if (children.length > 0) {
          result.push({ ...node, children });
        }
        break;
      }
      default: {
        let text = node.text.replace(/\s+/g, " ");
        if (state.previousWasSpace && text.startsWith(" ")) {
          text = text.slice(1);
        }
        if (text.length > 0) {
          state.previousWasSpace = text.endsWith(" ");
          result.push({ ...node, text });
        }
      }
    }
  }
  return result;
}

function visibleText(nodes: readonly InlineNode[]): string {
  let text = "";
  for (const node of nodes) {
    text +=
      node.type === "strong" || node.type === "em" || node.type === "strike" || node.type === "link"
        ? visibleText(node.children)
        : node.text;
  }
  return text;
}

interface Cursor {
  offset: number;
}

/**
 * Keeps only the visible characters in `[start, end)`. Wrappers are kept
 * around whatever part of their content survives; a mention is atomic and kept
 * only when it fits entirely.
 */
function sliceInline(
  nodes: readonly InlineNode[],
  start: number,
  end: number,
  cursor: Cursor,
): InlineNode[] {
  const result: InlineNode[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "strong":
      case "em":
      case "strike":
      case "link": {
        const children = sliceInline(node.children, start, end, cursor);
        if (children.length > 0) {
          result.push({ ...node, children });
        }
        break;
      }
      default: {
        const nodeStart = cursor.offset;
        const nodeEnd = nodeStart + node.text.length;
        cursor.offset = nodeEnd;
        if (nodeEnd <= start || nodeStart >= end) {
          break;
        }
        if (node.type === "mention") {
          if (nodeStart >= start && nodeEnd <= end) {
            result.push(node);
          }
          break;
        }
        const text = node.text.slice(Math.max(start, nodeStart) - nodeStart, Math.min(end, nodeEnd) - nodeStart);
        if (text.length > 0) {
          result.push({ ...node, text });
        }
      }
    }
  }
  return result;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Returns the inline nodes of a single-line excerpt of the Markdown `body`,
 * centred on the first match of `terms` in the visible text (the start when
 * nothing matches), with at most `maxLength` visible characters plus a "…" at
 * each cut end.
 */
export function buildSearchExcerpt(
  body: string,
  terms: readonly SearchTerm[],
  maxLength: number = SEARCH_BODY_EXCERPT_LENGTH,
): InlineNode[] {
  const flat: InlineNode[] = [];
  flattenBlocks(parseMarkdown(body), flat);
  let nodes = collapseWhitespace(emojiAsText(flat), { previousWasSpace: true });
  if (nodes.length === 0) {
    nodes = collapseWhitespace([{ type: "text", text: body }], { previousWasSpace: true });
  }
  const visible = visibleText(nodes);
  const length = visible.trimEnd().length;
  if (length === 0) {
    return [];
  }

  let start = 0;
  let end = length;
  if (length > maxLength) {
    const firstMatch = computeHighlightRanges(visible.slice(0, length), terms)[0];
    const anchor = firstMatch?.start ?? 0;
    const anchorEnd = firstMatch?.end ?? 0;
    start = Math.max(0, anchor - Math.floor(maxLength / 3));
    end = Math.min(length, start + maxLength);
    start = Math.max(0, end - maxLength);

    if (start > 0) {
      const nextSpace = visible.indexOf(" ", start);
      if (nextSpace !== -1 && nextSpace < anchor && nextSpace - start < WORD_SNAP_LIMIT) {
        start = nextSpace + 1;
      }
    }
    if (end < length) {
      const previousSpace = visible.lastIndexOf(" ", end);
      if (previousSpace > start && previousSpace >= anchorEnd && end - previousSpace < WORD_SNAP_LIMIT) {
        end = previousSpace;
      }
    }
    if (start > 0 && isLowSurrogate(visible.charCodeAt(start))) {
      start += 1;
    }
    if (end < length && isHighSurrogate(visible.charCodeAt(end - 1))) {
      end -= 1;
    }
    while (start < end && visible[start] === " ") {
      start += 1;
    }
    while (end > start && visible[end - 1] === " ") {
      end -= 1;
    }
  }

  const sliced = sliceInline(nodes, start, end, { offset: 0 });
  return [
    ...(start > 0 ? [{ type: "text", text: ELLIPSIS } as const] : []),
    ...sliced,
    ...(end < length ? [{ type: "text", text: ELLIPSIS } as const] : []),
  ];
}
