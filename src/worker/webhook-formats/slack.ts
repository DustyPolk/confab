/**
 * What tools send to Slack's incoming webhooks, as Message Markdown: `text`, `attachments`, and
 * `blocks`. Colors, buttons, and images are left out. So are the name and icon a tool asks for: the
 * Message always shows the webhook's own name.
 * https://docs.slack.dev/messaging/formatting-message-text
 */
import { MESSAGE_BODY_MAX_LENGTH } from "../../shared/validation";
import { asList, asObject, asText, bold, cut, link, plain, type Json } from "./markdown";

/** A payload with one of these was written for Slack, so its `text` has Slack's formatting. */
const SLACK_FIELDS = [
  "attachments",
  "blocks",
  "channel",
  "icon_emoji",
  "icon_url",
  "mrkdwn",
  "username",
];

/** The Message in a payload, or null when there is nothing in it to show. */
export function readSlackPayload(payload: Json): string | null {
  const text = asText(payload.text);
  if (!SLACK_FIELDS.some((field) => field in payload)) {
    // From a script: Markdown as in any Message, and Slack's links, which mean nothing else.
    return finish([rewriteOutsideCode(text, (part) => replaceTokens(part, (token) => token))]);
  }
  const blocks = blocksText(payload.blocks);
  const rest = join(asList(payload.attachments), attachmentText, "\n\n");
  // Beside blocks, Slack shows the text only in notifications. Uptime Kuma repeats it in an attachment.
  const lead = payload.mrkdwn === false ? plainLines(text) : mrkdwn(text);
  return finish([blocks === "" && !rest.includes(lead) ? lead : blocks, rest]);
}

function finish(parts: readonly string[]): string | null {
  const text = parts
    .filter((part) => part.trim() !== "")
    .join("\n\n")
    .trim();
  return text === "" ? null : cut(text, MESSAGE_BODY_MAX_LENGTH);
}

/** Joins what is not empty, and stops once there is more than a Message can hold. */
function join(items: readonly unknown[], read: (item: Json) => string, separator: string): string {
  let joined = "";
  for (const item of items) {
    const text = read(asObject(item));
    if (text !== "") {
      joined += (joined === "" ? "" : separator) + text;
    }
    if (joined.length > 2 * MESSAGE_BODY_MAX_LENGTH) {
      break;
    }
  }
  return joined;
}

function attachmentText(attachment: Json): string {
  const blocks = blocksText(attachment.blocks);
  if (blocks !== "") {
    return blocks;
  }
  const lines = [
    mrkdwn(asText(attachment.pretext)),
    bold(link(plain(asText(attachment.title)), asText(attachment.title_link))),
    mrkdwn(asText(attachment.text)),
    join(asList(attachment.fields), fieldText, "\n"),
  ].filter((line) => line.trim() !== "");
  return lines.length > 0 ? lines.join("\n") : mrkdwn(asText(attachment.fallback));
}

function fieldText({ title, value }: Json): string {
  const name = plain(asText(title));
  const text = mrkdwn(asText(value)).trim();
  if (name === "" || text === "") {
    return bold(name) + text;
  }
  return `**${name}:**${text.includes("\n") ? "\n" : " "}${text}`;
}

function blocksText(blocks: unknown): string {
  return join(asList(blocks), blockText, "\n\n");
}

function blockText(block: Json): string {
  switch (block.type) {
    case "header":
      return bold(plain(asText(asObject(block.text).text)));
    case "section":
      return [textObject(asObject(block.text)), join(asList(block.fields), textObject, "\n")]
        .filter((part) => part !== "")
        .join("\n");
    case "context":
      return join(asList(block.elements), textObject, " ");
    case "markdown":
      return asText(block.text);
    case "rich_text":
      return join(asList(block.elements), richTextBlock, "\n");
    default:
      return "";
  }
}

function textObject({ type, text }: Json): string {
  switch (type) {
    case "mrkdwn":
      return mrkdwn(asText(text));
    case "plain_text":
      return plainLines(asText(text));
    default:
      return "";
  }
}

function richTextBlock(block: Json): string {
  switch (block.type) {
    case "rich_text_section":
      return richText(block);
    case "rich_text_quote":
      return richText(block).replace(/^/gm, "> ");
    case "rich_text_preformatted":
      return fence(join(asList(block.elements), ({ text, url }) => asText(text) || asText(url), ""));
    case "rich_text_list": {
      let number = 0;
      return join(
        asList(block.elements),
        (item) => {
          number += 1;
          return `${block.style === "ordered" ? `${number}.` : "-"} ${richText(item)}`;
        },
        "\n",
      );
    }
    default:
      return "";
  }
}

function richText({ elements }: Json): string {
  return join(
    asList(elements),
    ({ type, text, url, name, range, style }) => {
      switch (type) {
        case "text": {
          const source = asText(text);
          const { bold: isBold, italic, strike, code } = asObject(style);
          // Emphasis holds only when it touches the words, so the spaces around them stay outside.
          const words = source.trim();
          if (words === "") {
            return source;
          }
          let styled = code === true ? inlineCode(words) : plainLines(words);
          if (strike === true) styled = `~~${styled}~~`;
          if (italic === true) styled = `*${styled}*`;
          if (isBold === true) styled = bold(styled);
          const start = source.length - source.trimStart().length;
          return source.slice(0, start) + styled + source.slice(start + words.length);
        }
        case "link":
          return link(plain(asText(text) || asText(url)), asText(url));
        case "emoji":
          return `:${plain(asText(name))}:`;
        case "broadcast":
          return `@${plain(asText(range))}`;
        default:
          return "";
      }
    },
    "",
  );
}

function plainLines(text: string): string {
  return text.split("\n").map(plain).join("\n");
}

/**
 * `text` without any of `characters` at its end. It reads each one once, while a pattern
 * such as `/\n+$/` starts again at every line break.
 */
function withoutEnd(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function fence(code: string): string {
  return code.trim() === "" ? "" : `\`\`\`\n${withoutEnd(code.replace(/^\n+/, ""), "\n")}\n\`\`\``;
}

function inlineCode(code: string): string {
  return code.includes("`") ? plainLines(code) : `\`${code}\``;
}

/** Slack escapes these three characters and no others. */
function unescape(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Slack's own markup, "mrkdwn", as Markdown. */
function mrkdwn(source: string): string {
  return rewriteOutsideCode(
    source,
    (part) => {
      // Links are set aside while the emphasis is rewritten, because an address may hold `*` or `~`.
      const aside: string[] = [];
      const keep = (markdown: string): string => `\u{e000}${aside.push(markdown) - 1}\u{e001}`;
      const text = replaceTokens(part.replace(/[\u{e000}\u{e001}]/gu, ""), keep)
        .replace(/https?:\/\/[^\s<>|*`\u{e000}\u{e001}]+/gu, (match) => {
          const url = withoutEnd(match, ".,;:!?)'\"]");
          return keep(link(plain(unescape(url)), unescape(url))) + match.slice(url.length);
        })
        .replace(/(?<![\p{L}\p{N}*])\*(?![\s*])([^*\n]*[^*\s])\*(?![\p{L}\p{N}*])/gu, "**$1**")
        .replace(/(?<![\p{L}\p{N}~])~(?![\s~])([^~\n]*[^~\s])~(?![\p{L}\p{N}~])/gu, "~~$1~~");
      return unescape(text).replace(
        /\u{e000}(\d+)\u{e001}/gu,
        (_, index: string) => aside[Number(index)] ?? "",
      );
    },
    (code) =>
      code.startsWith("```")
        ? `\n${fence(unescape(code.slice(3, -3)))}\n`
        : unescape(code),
  );
}

function rewriteOutsideCode(
  source: string,
  outside: (part: string) => string,
  code: (part: string) => string = (part) => part,
): string {
  return source
    .split(/(```[^]*?```|`[^`\n]+`)/)
    .map((part, index) => (index % 2 === 1 ? code(part) : outside(part)))
    .join("");
}

/** Rewrites `<address|label>`, `<#channel|name>`, and `<!channel>`. Other tags stay as they are. */
function replaceTokens(source: string, keep: (markdown: string) => string): string {
  return source.replace(
    /<(https?:\/\/|mailto:|[#@!])([^<>|\n]*)(?:\|([^<>\n]*))?>/g,
    (whole, start: string, rest: string, label: string | undefined) => {
      switch (start) {
        case "!":
          // `<!channel>` alerts nobody here, but says what the tool meant.
          if (label !== undefined) {
            return keep(plain(unescape(label)));
          }
          return /^(channel|here|everyone)$/.test(rest) ? keep(`@${rest}`) : whole;
        case "#":
        case "@":
          return keep(plain(start + (label ?? rest).replace(/^[#@]/, "")));
        case "mailto:":
          return keep(plain(unescape(label ?? rest)));
        default: {
          const url = unescape(start + rest);
          return keep(link(plain(unescape(label ?? "")) || plain(url), url));
        }
      }
    },
  );
}
