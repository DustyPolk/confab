export type MarkdownFormatAction =
  | "bold"
  | "italic"
  | "strike"
  | "link"
  | "inline-code"
  | "code-block"
  | "blockquote";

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
