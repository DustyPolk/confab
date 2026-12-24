/**
 * Safe, dependency-free Markdown subset parser for Message bodies.
 *
 * Messages store canonical source text and the client renders a lightweight
 * subset from this AST: bold, italic, strikethrough, inline code, fenced code
 * blocks, blockquotes, lists, and safe links. Nothing here produces HTML: the React
 * renderer maps AST nodes to elements and text, so raw HTML, scripts, embeds,
 * images, and iframes can never be interpreted or executed.
 *
 * Safety rules:
 * - Raw HTML-looking tags and comments become inert `html` tokens that the
 *   renderer emits as literal text. Markup inside them (for example
 *   `href="@ada"`) is never parsed for mentions or links.
 * - Markdown image syntax is not supported; `![alt](url)` stays literal text
 *   and never becomes an `<img>` or a link.
 * - Links are restricted to `http:`, `https:`, and `mailto:` URLs. Destinations
 *   are trimmed, rejected when they contain control characters, whitespace, or
 *   backslashes, and validated with the platform URL parser. Unsafe or
 *   unsupported destinations fall back to the readable label text; the link is
 *   never emitted. The renderer opens links with `target="_blank"` and
 *   `rel="noopener noreferrer nofollow"`.
 * - A web address typed as it is becomes a link to itself, by the same rules.
 *   Markup in it, such as `_` or `@ada`, is part of the address.
 * - Malformed markup never throws: unclosed emphasis markers and code spans
 *   stay literal, unclosed links stay literal, and an unclosed fence treats
 *   the remainder as code.
 *
 * Mentions: direct `@handle` tokens in plain text runs become `mention`
 * candidates on the AST. Code spans, fenced code blocks, link labels and
 * destinations, raw HTML tags, and backslash-escaped `@` never produce
 * candidates. Token boundaries are documented on `tryParseMention` below and
 * mirrored by the composer's query detection in `src/shared/mentions.ts`.
 *
 * Custom emoji: `:name:` becomes an `emoji` candidate in the same way, also in a
 * link's label. Only the renderer knows which ones exist, and shows any other as
 * it was typed. See `tryParseEmoji`.
 */
import { customEmojiNameIn } from "./custom-emoji";

/** Maximum nesting accepted for blockquotes; deeper markers render as text. */
const MAX_BLOCKQUOTE_DEPTH = 8;
/** Maximum nesting accepted for lists; deeper items join the deepest list. */
const MAX_LIST_DEPTH = 8;

/** Handle-shaped mention token bounds, matching the Handle validation rule. */
const MENTION_MIN_LENGTH = 2;
const MENTION_MAX_LENGTH = 32;

const ASCII_PUNCTUATION = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const HANDLE_CHAR = /^[A-Za-z0-9_-]$/;
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
/** Characters that must not precede `@` (prevents emails, `@@`, and escaped `\@`). */
const MENTION_PREVIOUS_FORBIDDEN = /[\p{L}\p{N}_@.+\-\\]/u;
/** Characters that must not follow a mention token. */
const MENTION_NEXT_FORBIDDEN = /[\p{L}\p{N}_@\-]/u;
const WHITESPACE = /^\s$/;

const FENCE_OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSING = /^ {0,3}(`{3,}|~{3,})\s*$/;
const BLOCKQUOTE_LINE = /^ {0,3}> ?(.*)$/;
const LIST_LINE = /^([ \t]*)(?:[-*]|(\d{1,9})\.)(?:[ \t]+(.*))?$/;
/** Spaces that put an item, or more text of one, inside the item above it. */
const LIST_INDENT = 2;
const TAB_WIDTH = 4;
const CODE_LANGUAGE = /^[A-Za-z0-9_+-]{1,32}/;

const HTML_DECLARATION = /<![A-Za-z][^<>]*>/y;
const HTML_TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*?)?\/?>/y;

export type InlineNode =
  | { type: "text"; text: string }
  /** Raw HTML-looking source that is rendered as literal text, never as markup. */
  | { type: "html"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "link"; url: string; children: InlineNode[] }
  /** Direct `@handle` candidate token; the renderer resolves it against structured mentions. */
  | { type: "mention"; handle: string; text: string }
  /** `:name:` in the form of a Custom emoji's; the renderer resolves it against those that exist. */
  | { type: "emoji"; name: string; text: string };

export type BlockNode =
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "code-block"; language: string | null; code: string }
  | { type: "blockquote"; children: BlockNode[] }
  | ListNode;

export interface ListNode {
  type: "list";
  ordered: boolean;
  /** The number of the first item; the others count up from it. 1 for bullets. */
  start: number;
  items: ListItem[];
}

export interface ListItem {
  children: InlineNode[];
  /** The lists inside this item. */
  lists: ListNode[];
}

interface InlineOptions {
  allowLinks: boolean;
  allowMentions: boolean;
}

/**
 * Validates and canonicalizes one link destination. Only `http:`, `https:`, and
 * `mailto:` links are accepted. Every other scheme (including `javascript:`,
 * `data:`, `vbscript:`, `file:`, and `blob:`), scheme-less and protocol-relative
 * URLs, relative paths, and values containing whitespace, control characters,
 * or backslashes return null so the renderer can drop the link.
 */
export function sanitizeLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || /\s/.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch === null) {
    return null;
  }
  const scheme = schemeMatch[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https") {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== `${scheme}:` || parsed.hostname.length === 0) {
      return null;
    }
    return parsed.href;
  }
  if (scheme === "mailto") {
    const rest = trimmed.slice(schemeMatch[0].length);
    if (rest.length === 0 || rest.length > 2048) {
      return null;
    }
    if (rest.startsWith("/") || rest.startsWith("\\")) {
      return null;
    }
    return `mailto:${rest}`;
  }
  return null;
}

function normalizeNewlines(source: string): string {
  return source.replace(/\r\n?/g, "\n");
}

function isWhitespaceChar(char: string | undefined): boolean {
  return char !== undefined && WHITESPACE.test(char);
}

function isFenceOpening(line: string): { char: string; length: number; info: string } | null {
  const match = FENCE_OPENING.exec(line);
  if (match === null) {
    return null;
  }
  const marker = match[1] ?? "";
  const info = match[2] ?? "";
  // CommonMark: a backtick fence's info string cannot contain backticks.
  if (marker.startsWith("`") && info.includes("`")) {
    return null;
  }
  return { char: marker[0] ?? "`", length: marker.length, info };
}

function isFenceClosing(line: string, char: string, length: number): boolean {
  const match = FENCE_CLOSING.exec(line);
  if (match === null) {
    return false;
  }
  const marker = match[1] ?? "";
  return marker[0] === char && marker.length >= length;
}

function parseCodeLanguage(info: string): string | null {
  const trimmed = info.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = CODE_LANGUAGE.exec(trimmed);
  return match?.[0] ?? null;
}

/**
 * Parses Message source into safe block nodes. Plain text, unknown syntax
 * (headings, tables), and malformed markup remain readable as text.
 */
export function parseMarkdown(source: string): BlockNode[] {
  return parseBlocks(normalizeNewlines(source), 0);
}

interface ListLine {
  indent: number;
  /** Null for a bullet. */
  number: number | null;
  text: string;
}

function indentWidth(space: string): number {
  let width = 0;
  for (const char of space) {
    width += char === "\t" ? TAB_WIDTH : 1;
  }
  return width;
}

function parseListLine(line: string): ListLine | null {
  const match = LIST_LINE.exec(line);
  if (match === null) {
    return null;
  }
  return {
    indent: indentWidth(match[1] ?? ""),
    number: match[2] === undefined ? null : Number(match[2]),
    text: (match[3] ?? "").trim(),
  };
}

/**
 * Whether a line starts a list. A number of more than two digits is more likely a year
 * that starts a sentence, and right below other text only "1." counts as a list.
 */
function startsList(item: ListLine | null, belowText: boolean): item is ListLine {
  if (item === null || item.text.length === 0) {
    return false;
  }
  return item.number === null || (belowText ? item.number === 1 : item.number <= 99);
}

/**
 * Parses the list that starts at `lines[from]`. A number that doesn't follow the one before
 * it starts another list, so that the numbers shown are the ones that were typed. Only
 * "1. 1. 1." counts up. A line that is neither an item nor indented ends the list.
 */
function parseList(lines: readonly string[], from: number): { list: ListNode; next: number } {
  interface OpenList {
    list: ListNode;
    indent: number;
    onlyOnes: boolean;
  }
  const open: OpenList[] = [];
  const texts: { item: ListItem; lines: string[] }[] = [];
  let index = from;

  function start(line: ListLine): OpenList {
    const ordered = line.number !== null;
    return {
      list: { type: "list", ordered, start: line.number ?? 1, items: [] },
      indent: line.indent,
      onlyOnes: true,
    };
  }

  function follows({ list, onlyOnes }: OpenList, line: ListLine): boolean {
    if (line.number === null || !list.ordered) {
      return line.number === null && !list.ordered;
    }
    return line.number === list.start + list.items.length || (onlyOnes && line.number === 1);
  }

  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (
      line.trim().length === 0 ||
      isFenceOpening(line) !== null ||
      BLOCKQUOTE_LINE.test(line)
    ) {
      break;
    }
    const item = parseListLine(line);
    if (item === null) {
      const space = /^[ \t]*/.exec(line)?.[0] ?? "";
      if (indentWidth(space) < LIST_INDENT) {
        break;
      }
      texts.at(-1)?.lines.push(line.trim());
      continue;
    }
    while (open.length > 1 && item.indent < (open.at(-1)?.indent ?? 0)) {
      open.pop();
    }
    let current = open.at(-1);
    if (current === undefined) {
      current = start(item);
      open.push(current);
    } else if (item.indent >= current.indent + LIST_INDENT && open.length < MAX_LIST_DEPTH) {
      if (!startsList(item, false)) {
        break;
      }
      const inner = start(item);
      current.list.items.at(-1)?.lists.push(inner.list);
      open.push(inner);
      current = inner;
    } else if (!follows(current, item)) {
      const outer = open.at(-2);
      if (outer === undefined || !startsList(item, false)) {
        break;
      }
      current = start(item);
      outer.list.items.at(-1)?.lists.push(current.list);
      open[open.length - 1] = current;
    }
    const added: ListItem = { children: [], lists: [] };
    current.list.items.push(added);
    current.onlyOnes &&= item.number === 1;
    texts.push({ item: added, lines: [item.text] });
  }

  for (const { item, lines: text } of texts) {
    item.children = parseInline(text.join("\n"), { allowLinks: true, allowMentions: true });
  }
  const outermost = open[0];
  if (outermost === undefined) {
    throw new Error("A list needs a first item.");
  }
  return { list: outermost.list, next: index };
}

function parseBlocks(source: string, depth: number): BlockNode[] {
  const lines = source.split("\n");
  const blocks: BlockNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = isFenceOpening(line);
    if (fence !== null) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (isFenceClosing(current, fence.char, fence.length)) {
          index += 1;
          break;
        }
        codeLines.push(current);
        index += 1;
      }
      blocks.push({
        type: "code-block",
        language: parseCodeLanguage(fence.info),
        code: codeLines.join("\n"),
      });
      continue;
    }

    if (BLOCKQUOTE_LINE.test(line)) {
      const quotedLines: string[] = [];
      while (index < lines.length) {
        const match = BLOCKQUOTE_LINE.exec(lines[index] ?? "");
        if (match === null) {
          break;
        }
        quotedLines.push(match[1] ?? "");
        index += 1;
      }
      const quotedSource = quotedLines.join("\n");
      if (depth >= MAX_BLOCKQUOTE_DEPTH) {
        blocks.push({
          type: "paragraph",
          children: parseInline(quotedSource, { allowLinks: true, allowMentions: true }),
        });
      } else {
        blocks.push({ type: "blockquote", children: parseBlocks(quotedSource, depth + 1) });
      }
      continue;
    }

    if (startsList(parseListLine(line), false)) {
      const { list, next } = parseList(lines, index);
      blocks.push(list);
      index = next;
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (current.trim().length === 0) {
        break;
      }
      if (
        isFenceOpening(current) !== null ||
        BLOCKQUOTE_LINE.test(current) ||
        (paragraphLines.length > 0 && startsList(parseListLine(current), true))
      ) {
        break;
      }
      paragraphLines.push(current);
      index += 1;
    }
    blocks.push({
      type: "paragraph",
      children: parseInline(paragraphLines.join("\n"), {
        allowLinks: true,
        allowMentions: true,
      }),
    });
  }

  return blocks;
}

interface LinkScanIndex {
  matchingCloseBracket: Map<number, number>;
  matchingCloseParen: Map<number, number>;
  nextNonWs: Int32Array;
  prevNonWs: Int32Array;
  nextWs: Int32Array;
}

/**
 * Per-pass memoization and lazy structural indexes keeping inline scanning
 * strictly linear `O(N)` even on adversarial unclosed-delimiter inputs.
 */
interface InlineScanState {
  nextGtPos: number;
  noHtmlCommentCloseFrom: number;
  failedEmphasisCloseFrom: Map<string, number>;
  backtickRuns: Map<number, number[]> | null;
  linkIndex: LinkScanIndex | null;
  /** Up to here is text that was read as a web address and wasn't a valid one. */
  noAddressBefore: number;
}

function createInlineScanState(): InlineScanState {
  return {
    nextGtPos: -2,
    noHtmlCommentCloseFrom: Number.POSITIVE_INFINITY,
    failedEmphasisCloseFrom: new Map(),
    backtickRuns: null,
    linkIndex: null,
    noAddressBefore: 0,
  };
}

function countRun(source: string, start: number, char: string): number {
  let end = start;
  while (end < source.length && source[end] === char) {
    end += 1;
  }
  return end - start;
}

function getBacktickRuns(source: string, state: InlineScanState): Map<number, number[]> {
  if (state.backtickRuns !== null) {
    return state.backtickRuns;
  }
  const runs = new Map<number, number[]>();
  let index = 0;
  while (index < source.length) {
    if (source[index] === "`") {
      const run = countRun(source, index, "`");
      const positions = runs.get(run);
      if (positions === undefined) {
        runs.set(run, [index]);
      } else {
        positions.push(index);
      }
      index += run;
      continue;
    }
    index += 1;
  }
  state.backtickRuns = runs;
  return runs;
}

/**
 * Finds the closing backtick run of exactly `length` backticks at or after
 * `from`. Code spans treat backslashes literally, so escaped backticks do not
 * exist here. Returns the run's start or -1.
 */
function findBacktickClose(
  source: string,
  from: number,
  length: number,
  state: InlineScanState,
): number {
  const positions = getBacktickRuns(source, state).get(length);
  if (positions === undefined || positions.length === 0) {
    return -1;
  }
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (positions[mid]! < from) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low < positions.length ? positions[low]! : -1;
}

function isAsciiPunctuation(char: string | undefined): boolean {
  return char !== undefined && ASCII_PUNCTUATION.test(char);
}

function tryMatchHtml(source: string, start: number, state: InlineScanState): string | null {
  if (state.nextGtPos === -1) {
    return null;
  }
  if (state.nextGtPos <= start) {
    state.nextGtPos = source.indexOf(">", start + 1);
    if (state.nextGtPos === -1) {
      return null;
    }
  }
  if (source.startsWith("<!--", start)) {
    if (start >= state.noHtmlCommentCloseFrom) {
      return null;
    }
    const close = source.indexOf("-->", start + 4);
    if (close === -1) {
      state.noHtmlCommentCloseFrom = Math.min(state.noHtmlCommentCloseFrom, start);
      return null;
    }
    return source.slice(start, close + 3);
  }
  if (source[start + 1] === "!") {
    HTML_DECLARATION.lastIndex = start;
    const declaration = HTML_DECLARATION.exec(source);
    if (declaration !== null) {
      return declaration[0];
    }
  } else {
    HTML_TAG.lastIndex = start;
    const tag = HTML_TAG.exec(source);
    if (tag !== null) {
      return tag[0];
    }
  }
  return null;
}

interface ParsedLink {
  label: string;
  url: string;
  end: number;
}

function getLinkScanIndex(source: string, state: InlineScanState): LinkScanIndex {
  if (state.linkIndex !== null) {
    return state.linkIndex;
  }

  const matchingCloseBracket = new Map<number, number>();
  const openBrackets: number[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = countRun(source, index, "`");
      const close = findBacktickClose(source, index + run, run, state);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (char === "[") {
      openBrackets.push(index);
      index += 1;
      continue;
    }
    if (char === "]") {
      const open = openBrackets.pop();
      if (open !== undefined) {
        matchingCloseBracket.set(open, index);
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  const matchingCloseParen = new Map<number, number>();
  const openParens: number[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\" && cursor + 1 < source.length) {
      cursor += 2;
      continue;
    }
    if (char === "\n") {
      openParens.length = 0;
      cursor += 1;
      continue;
    }
    if (char === "(") {
      openParens.push(cursor);
      cursor += 1;
      continue;
    }
    if (char === ")") {
      const open = openParens.pop();
      if (open !== undefined) {
        matchingCloseParen.set(open, cursor);
      }
      cursor += 1;
      continue;
    }
    cursor += 1;
  }

  const len = source.length;
  const nextNonWs = new Int32Array(len + 1);
  const nextWs = new Int32Array(len + 1);
  const prevNonWs = new Int32Array(len);
  nextNonWs[len] = len;
  nextWs[len] = len;
  let lastNonWs = -1;
  for (let i = 0; i < len; i += 1) {
    if (!isWhitespaceChar(source[i])) {
      lastNonWs = i;
    }
    prevNonWs[i] = lastNonWs;
  }
  for (let i = len - 1; i >= 0; i -= 1) {
    if (isWhitespaceChar(source[i])) {
      nextNonWs[i] = nextNonWs[i + 1]!;
      nextWs[i] = i;
    } else {
      nextNonWs[i] = i;
      nextWs[i] = nextWs[i + 1]!;
    }
  }

  const linkIndex: LinkScanIndex = {
    matchingCloseBracket,
    matchingCloseParen,
    nextNonWs,
    prevNonWs,
    nextWs,
  };
  state.linkIndex = linkIndex;
  return linkIndex;
}

/**
 * Attempts to parse `[label](url)` starting at `start` (`source[start] === "["`).
 * Brackets in the label may nest, code spans in the label are skipped, and
 * parentheses in the destination balance. Returns null for malformed syntax so
 * the caller can keep the source literal.
 */
function tryParseLink(source: string, start: number, state: InlineScanState): ParsedLink | null {
  const linkIndex = getLinkScanIndex(source, state);
  const labelEnd = linkIndex.matchingCloseBracket.get(start);
  if (labelEnd === undefined || labelEnd === start + 1) {
    return null;
  }
  const openParen = labelEnd + 1;
  if (source[openParen] !== "(") {
    return null;
  }
  const closeParen = linkIndex.matchingCloseParen.get(openParen);
  if (closeParen === undefined) {
    return null;
  }
  const urlStart = openParen + 1;
  if (urlStart >= closeParen) {
    return null;
  }
  const firstNonWs = linkIndex.nextNonWs[urlStart]!;
  const lastNonWs = linkIndex.prevNonWs[closeParen - 1]!;
  if (firstNonWs > lastNonWs || linkIndex.nextWs[firstNonWs]! <= lastNonWs) {
    return null;
  }
  return {
    label: source.slice(start + 1, labelEnd),
    url: source.slice(firstNonWs, lastNonWs + 1),
    end: closeParen + 1,
  };
}

interface ParsedMention {
  handle: string;
  text: string;
  end: number;
}

/**
 * Parses one direct `@handle` token starting at `start`. Boundaries:
 * - `@` must start the text or follow something other than a Unicode letter,
 *   digit, `_`, `-`, `.`, `+`, `@`, or `\`; this keeps `foo@bar`, email
 *   addresses, `@@ada`, and escaped `\@ada` out.
 * - The handle run is the maximal sequence of `[A-Za-z0-9_-]`; it must be
 *   2-32 characters and is normalized to lowercase for lookup.
 * - The token must end before a character other than a Unicode letter, digit,
 *   `_`, `-`, or `@`; punctuation such as `.`, `,`, `)`, `!`, and `/` ends it.
 */
function tryParseMention(source: string, start: number): ParsedMention | null {
  if (source[start] !== "@") {
    return null;
  }
  const previous = source[start - 1];
  if (previous !== undefined && MENTION_PREVIOUS_FORBIDDEN.test(previous)) {
    return null;
  }
  let end = start + 1;
  while (end < source.length && HANDLE_CHAR.test(source[end] ?? "")) {
    end += 1;
  }
  const raw = source.slice(start + 1, end);
  if (raw.length < MENTION_MIN_LENGTH || raw.length > MENTION_MAX_LENGTH) {
    return null;
  }
  const next = source[end];
  if (next !== undefined && MENTION_NEXT_FORBIDDEN.test(next)) {
    return null;
  }
  return { handle: raw.toLowerCase(), text: source.slice(start, end), end };
}

const EMOJI_TOKEN = /:[a-z0-9_-]{2,30}:/y;
/** Characters that must not precede a `:name:`, unless they end another one. */
const EMOJI_PREVIOUS_FORBIDDEN = /[\p{L}\p{N}_:/]/u;
const EMOJI_NEXT_FORBIDDEN = /[\p{L}\p{N}]/u;

/**
 * Parses one `:name:` token starting at `start`. It must not touch a letter or
 * digit, or follow `:` or `/`, which keeps times, ratios, and `a::b` out.
 * `afterEmoji` says that the character before ends another token, so several can
 * stand side by side.
 */
function tryParseEmoji(source: string, start: number, afterEmoji: boolean): string | null {
  EMOJI_TOKEN.lastIndex = start;
  const token = EMOJI_TOKEN.exec(source)?.[0];
  if (token === undefined || customEmojiNameIn(token) === null) {
    return null;
  }
  const previous = source[start - 1];
  if (!afterEmoji && previous !== undefined && EMOJI_PREVIOUS_FORBIDDEN.test(previous)) {
    return null;
  }
  const next = source[start + token.length];
  return next !== undefined && EMOJI_NEXT_FORBIDDEN.test(next) ? null : token;
}

function canOpenEmphasis(
  source: string,
  start: number,
  char: "*" | "_",
  count: number,
): boolean {
  const after = source[start + count];
  if (after === undefined || isWhitespaceChar(after)) {
    return false;
  }
  if (char === "_") {
    const before = source[start - 1];
    if (before !== undefined && WORD_CHAR.test(before)) {
      return false;
    }
  }
  return true;
}

/**
 * Finds the closing delimiter run of exactly `count` copies of `char` at or
 * after `from`. Code spans and escapes are skipped. The closing run must not be
 * preceded by whitespace, and an underscore close must not be followed by a
 * word character so intraword underscores stay literal.
 */
function findClosingEmphasis(
  source: string,
  from: number,
  char: "*" | "_" | "~",
  count: number,
  state: InlineScanState,
): number {
  const cacheKey = `${char}${count}`;
  const failedFrom = state.failedEmphasisCloseFrom.get(cacheKey);
  if (failedFrom !== undefined && from >= failedFrom) {
    return -1;
  }
  let index = from;
  while (index < source.length) {
    const current = source[index];
    if (current === "\\") {
      index += 2;
      continue;
    }
    if (current === "`") {
      const run = countRun(source, index, "`");
      const close = findBacktickClose(source, index + run, run, state);
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (current === char) {
      const run = countRun(source, index, char);
      if (run === count && index > from) {
        const before = source[index - 1];
        const after = source[index + run];
        const boundaryOk =
          before !== undefined &&
          !isWhitespaceChar(before) &&
          (char !== "_" || after === undefined || !WORD_CHAR.test(after));
        if (boundaryOk) {
          return index;
        }
      }
      index += run;
      continue;
    }
    index += 1;
  }
  state.failedEmphasisCloseFrom.set(
    cacheKey,
    failedFrom === undefined ? from : Math.min(failedFrom, from),
  );
  return -1;
}

function parseEmphasis(
  source: string,
  start: number,
  char: "*" | "_",
  options: InlineOptions,
  state: InlineScanState,
): { node: InlineNode; end: number } | null {
  const run = countRun(source, start, char);
  if (run === 0) {
    return null;
  }
  const candidates: number[] = [];
  if (run >= 3) {
    candidates.push(3);
  }
  if (run >= 2) {
    candidates.push(2);
  }
  if (run === 1) {
    candidates.push(1);
  }
  for (const count of candidates) {
    if (!canOpenEmphasis(source, start, char, count)) {
      continue;
    }
    const close = findClosingEmphasis(source, start + count, char, count, state);
    if (close === -1) {
      continue;
    }
    const inner = source.slice(start + count, close);
    const children = parseInline(inner, options);
    const wrapped: InlineNode =
      count === 3
        ? { type: "strong", children: [{ type: "em", children }] }
        : count === 2
          ? { type: "strong", children }
          : { type: "em", children };
    return { node: wrapped, end: close + count };
  }
  return null;
}

function parseStrike(
  source: string,
  start: number,
  options: InlineOptions,
  state: InlineScanState,
): { node: InlineNode; end: number } | null {
  const run = countRun(source, start, "~");
  if (run !== 2) {
    return null;
  }
  const after = source[start + 2];
  if (after === undefined || isWhitespaceChar(after)) {
    return null;
  }
  const close = findClosingEmphasis(source, start + 2, "~", 2, state);
  if (close === -1) {
    return null;
  }
  const inner = source.slice(start + 2, close);
  return {
    node: { type: "strike", children: parseInline(inner, options) },
    end: close + 2,
  };
}

/** Ends at Chinese and Japanese punctuation too, which no space follows. Webhooks escape `_` and the like. */
const TYPED_ADDRESS =
  /https?:\/\/(?:[^\s<>"`\\\u3000-\u303f\uff00-\uffef]|\\[!#$%&'()*+,\-./:;=?@[\]^_{|}~])+/iy;
const TRAILING_PUNCTUATION = "?!.,:;*_~'])";

/**
 * Parses a web address typed as it is, starting at `start`. Punctuation at its
 * end belongs to the sentence, and so does a `)` that the address doesn't open.
 * After `](` it is part of a link or image that wasn't one, and stays text.
 * One that isn't valid is read only once, so an `http://` inside it isn't tried
 * again: a long Message full of them would take quadratic time.
 */
function tryParseTypedAddress(
  source: string,
  start: number,
  state: InlineScanState,
): { text: string; url: string; end: number } | null {
  if (
    start < state.noAddressBefore ||
    WORD_CHAR.test(source[start - 1] ?? "") ||
    source.startsWith("](", start - 2)
  ) {
    return null;
  }
  TYPED_ADDRESS.lastIndex = start;
  const typed = TYPED_ADDRESS.exec(source)?.[0] ?? "";
  let unopened = typed.split(")").length - typed.split("(").length;
  let length = typed.length;
  while (length > 0 && TRAILING_PUNCTUATION.includes(typed.charAt(length - 1))) {
    if (typed[length - 1] === ")") {
      if (unopened <= 0) {
        break;
      }
      unopened -= 1;
    }
    length -= typed[length - 2] === "\\" ? 2 : 1;
  }
  const text = typed.slice(0, length).replaceAll("\\", "");
  const url = sanitizeLinkUrl(text);
  if (url === null) {
    state.noAddressBefore = start + typed.length;
    return null;
  }
  return { text, url, end: start + length };
}

function parseInline(source: string, options: InlineOptions): InlineNode[] {
  const nodes: InlineNode[] = [];
  const state = createInlineScanState();
  let text = "";
  const flushText = (): void => {
    if (text.length > 0) {
      nodes.push({ type: "text", text });
      text = "";
    }
  };

  let index = 0;
  let emojiEnd = -1;
  /** In an address that was typed as it is and isn't a link, up to the next space. */
  let inAddress = false;
  while (index < source.length) {
    const char = source[index] ?? "";

    if (char === ":" && !inAddress) {
      const token = tryParseEmoji(source, index, index === emojiEnd);
      if (token !== null) {
        flushText();
        nodes.push({ type: "emoji", name: token.slice(1, -1), text: token });
        index += token.length;
        emojiEnd = index;
        continue;
      }
      inAddress = source.startsWith("://", index);
    } else if (inAddress && isWhitespaceChar(char)) {
      inAddress = false;
    }

    if (char === "\\" && isAsciiPunctuation(source[index + 1])) {
      text += source[index + 1] ?? "";
      index += 2;
      continue;
    }

    if (char === "`") {
      const run = countRun(source, index, "`");
      const close = findBacktickClose(source, index + run, run, state);
      if (close !== -1) {
        flushText();
        let code = source.slice(index + run, close);
        // CommonMark strips one surrounding space when both sides are spaces.
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        nodes.push({ type: "code", text: code });
        index = close + run;
        continue;
      }
      text += "`".repeat(run);
      index += run;
      continue;
    }

    if ((char === "h" || char === "H") && options.allowLinks) {
      const address = tryParseTypedAddress(source, index, state);
      if (address !== null) {
        flushText();
        nodes.push({
          type: "link",
          url: address.url,
          children: [{ type: "text", text: address.text }],
        });
        index = address.end;
        continue;
      }
    }

    // Markdown image syntax is never supported; keep it literal and never
    // reinterpret its bracket tail as a link.
    if (char === "!" && source[index + 1] === "[") {
      text += "![";
      index += 2;
      continue;
    }

    if (char === "[" && options.allowLinks) {
      const link = tryParseLink(source, index, state);
      if (link !== null) {
        flushText();
        const labelNodes = parseInline(link.label, {
          allowLinks: false,
          allowMentions: false,
        });
        const url = sanitizeLinkUrl(link.url);
        if (url !== null) {
          nodes.push({ type: "link", url, children: labelNodes });
        } else {
          nodes.push(...labelNodes);
        }
        index = link.end;
        continue;
      }
      text += "[";
      index += 1;
      continue;
    }

    if (char === "<") {
      const html = tryMatchHtml(source, index, state);
      if (html !== null) {
        flushText();
        nodes.push({ type: "html", text: html });
        index += html.length;
        continue;
      }
      text += "<";
      index += 1;
      continue;
    }

    if (char === "*" || char === "_") {
      const emphasis = parseEmphasis(source, index, char, options, state);
      if (emphasis !== null) {
        flushText();
        nodes.push(emphasis.node);
        index = emphasis.end;
        continue;
      }
      const run = countRun(source, index, char);
      text += char.repeat(run);
      index += run;
      continue;
    }

    if (char === "~") {
      const strike = parseStrike(source, index, options, state);
      if (strike !== null) {
        flushText();
        nodes.push(strike.node);
        index = strike.end;
        continue;
      }
      const run = countRun(source, index, "~");
      text += "~".repeat(run);
      index += run;
      continue;
    }

    if (char === "@" && options.allowMentions) {
      const mention = tryParseMention(source, index);
      if (mention !== null) {
        flushText();
        nodes.push({ type: "mention", handle: mention.handle, text: mention.text });
        index = mention.end;
        continue;
      }
      text += "@";
      index += 1;
      continue;
    }

    text += char;
    index += 1;
  }

  flushText();
  return nodes;
}

/** The words of a Message without its Markdown, for places that show text alone. */
export function markdownToText(source: string): string {
  const inline = (nodes: readonly InlineNode[]): string =>
    nodes.map((node) => ("children" in node ? inline(node.children) : node.text)).join("");
  const list = (node: ListNode): string =>
    node.items.map((item) => [inline(item.children), ...item.lists.map(list)].join("\n")).join("\n");
  const blocks = (nodes: readonly BlockNode[]): string =>
    nodes
      .map((node) => {
        switch (node.type) {
          case "paragraph":
            return inline(node.children);
          case "code-block":
            return node.code;
          case "blockquote":
            return blocks(node.children);
          case "list":
            return list(node);
        }
      })
      .join("\n");
  return blocks(parseMarkdown(source));
}
