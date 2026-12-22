import { parseMarkdown } from "../shared/markdown";

export type MarkdownFormatAction =
  | "bold"
  | "italic"
  | "strike"
  | "link"
  | "inline-code"
  | "code-block"
  | "blockquote"
  | "bullet-list"
  | "number-list";

export interface FormatEditResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

function wrapSelection(
  value: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string,
  placeholder: string,
): FormatEditResult {
  const before = value.slice(0, start);
  const selected = value.slice(start, end);
  const after = value.slice(end);
  const inner = selected.length > 0 ? selected : placeholder;
  const next = `${before}${prefix}${inner}${suffix}${after}`;
  const nextStart = start + prefix.length;
  const nextEnd = nextStart + inner.length;
  return { value: next, selectionStart: nextStart, selectionEnd: nextEnd };
}

/** An item as it is typed: its indentation, its bullet or number, and its text. */
const LIST_ITEM = /^([ \t]*)(?:([-*])|(\d{1,9})\.)(?:[ \t]+|$)(.*)$/;

/** Makes the selected lines a list, or plain lines again when they are that list already. */
function toggleList(
  value: string,
  start: number,
  end: number,
  ordered: boolean,
): FormatEditResult {
  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const nextBreak = value.indexOf("\n", end);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split("\n");
  const isListed = (line: string): boolean => {
    const match = LIST_ITEM.exec(line);
    return match !== null && (match[3] !== undefined) === ordered;
  };
  const filled = lines.filter((line) => line.trim().length > 0);
  const remove = filled.length > 0 && filled.every(isListed);
  let number = 0;
  const changed = lines.map((line) => {
    if (line.trim().length === 0 && lines.length > 1) {
      return line;
    }
    const match = LIST_ITEM.exec(line);
    const indent = match?.[1] ?? "";
    const text = match?.[4] ?? line;
    number += 1;
    return `${indent}${remove ? "" : ordered ? `${number}. ` : "- "}${text}`;
  });
  const block = changed.join("\n");
  const blockEnd = lineStart + block.length;
  // The caret keeps its distance to the end of the line, because only the start changed.
  const caret = Math.max(lineStart, blockEnd - (lineEnd - end));
  return {
    value: `${value.slice(0, lineStart)}${block}${value.slice(lineEnd)}`,
    selectionStart: start === end ? caret : lineStart,
    selectionEnd: start === end ? caret : blockEnd,
  };
}

/**
 * Goes on with a list after a new line was typed in it, just before `caret`: starts the next
 * item, or ends the list when the item above is empty. Null when there is no list to go on with.
 */
export function continueList(value: string, caret: number): FormatEditResult | null {
  const breakAt = caret - 1;
  if (value[breakAt] !== "\n") {
    return null;
  }
  const lineStart = breakAt === 0 ? 0 : value.lastIndexOf("\n", breakAt - 1) + 1;
  const match = LIST_ITEM.exec(value.slice(lineStart, breakAt));
  if (match === null) {
    return null;
  }
  const [, indent = "", bullet, digits, text = ""] = match;
  const isEmpty = text.trim().length === 0;
  // The parser knows what is a list and what is code, or a sentence that starts with a year.
  // It takes no list without text, so an empty item is judged as if it had some.
  const above = `${value.slice(0, breakAt)}${isEmpty ? " text" : ""}`;
  if (parseMarkdown(above).at(-1)?.type !== "list") {
    return null;
  }
  const after = value.slice(caret);
  if (isEmpty && (after.length === 0 || after.startsWith("\n"))) {
    return {
      value: `${value.slice(0, lineStart)}${after}`,
      selectionStart: lineStart,
      selectionEnd: lineStart,
    };
  }
  const number = digits === undefined ? null : Number(digits) + 1;
  const marker = `${indent}${number === null ? bullet : `${number}.`} `;
  return {
    value: `${value.slice(0, caret)}${marker}${number === null ? after : countOn(after, indent, number)}`,
    selectionStart: caret + marker.length,
    selectionEnd: caret + marker.length,
  };
}

/** Moves the numbers of the items below a new one with `number` up by one. */
function countOn(after: string, indent: string, number: number): string {
  const lines = after.split("\n");
  let taken = number;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = LIST_ITEM.exec(line);
    if (match?.[1] === indent) {
      if (match[3] === undefined || Number(match[3]) !== taken) {
        break;
      }
      taken += 1;
      lines[index] = `${indent}${taken}${line.slice(indent.length + match[3].length)}`;
    } else if (!/^[ \t]/.test(line)) {
      break;
    }
  }
  return lines.join("\n");
}

/**
 * Applies one Markdown formatting primitive (matched 1:1 to `src/shared/markdown.ts`)
 * around the current textarea selection and returns the updated draft and selection range.
 */
export function applyMarkdownFormat(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  action: MarkdownFormatAction,
): FormatEditResult {
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));

  switch (action) {
    case "bold":
      return wrapSelection(value, start, end, "**", "**", "bold text");
    case "italic":
      return wrapSelection(value, start, end, "*", "*", "italic text");
    case "strike":
      return wrapSelection(value, start, end, "~~", "~~", "strikethrough");
    case "inline-code":
      return wrapSelection(value, start, end, "`", "`", "code");
    case "link": {
      const before = value.slice(0, start);
      const selected = value.slice(start, end);
      const after = value.slice(end);
      const label = selected.length > 0 ? selected : "link text";
      const url = "https://";
      const next = `${before}[${label}](${url})${after}`;
      const urlStart = before.length + 1 + label.length + 2;
      return { value: next, selectionStart: urlStart, selectionEnd: urlStart + url.length };
    }
    case "code-block": {
      const before = value.slice(0, start);
      const selected = value.slice(start, end);
      const after = value.slice(end);
      const needsLeadingNewline = before.length > 0 && !before.endsWith("\n");
      const needsTrailingNewline = after.length > 0 && !after.startsWith("\n");
      const open = `${needsLeadingNewline ? "\n" : ""}\`\`\`\n`;
      const close = `\n\`\`\`${needsTrailingNewline ? "\n" : ""}`;
      const inner = selected.length > 0 ? selected : "code";
      const next = `${before}${open}${inner}${close}${after}`;
      const innerStart = before.length + open.length;
      return { value: next, selectionStart: innerStart, selectionEnd: innerStart + inner.length };
    }
    case "blockquote": {
      const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const lineEndIndex = value.indexOf("\n", end);
      const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
      const block = value.slice(lineStart, lineEnd);
      const quoted = block
        .split("\n")
        .map((line) => (line.startsWith("> ") ? line : `> ${line}`))
        .join("\n");
      const next = `${value.slice(0, lineStart)}${quoted}${value.slice(lineEnd)}`;
      const delta = quoted.length - block.length;
      const nextStart = start === end ? start + delta : lineStart;
      const nextEnd = end + delta;
      return { value: next, selectionStart: nextStart, selectionEnd: nextEnd };
    }
    case "bullet-list":
    case "number-list":
      return toggleList(value, start, end, action === "number-list");
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** Inserts an `@` mention trigger at the caret, adding a leading space when needed. */
export function insertMentionTrigger(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): FormatEditResult {
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const before = value.slice(0, start);
  const after = value.slice(end);
  const needsSpace = before.length > 0 && !/\s$/.test(before);
  const insertion = needsSpace ? " @" : "@";
  const next = `${before}${insertion}${after}`;
  const caret = before.length + insertion.length;
  return { value: next, selectionStart: caret, selectionEnd: caret };
}
