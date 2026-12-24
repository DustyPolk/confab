/** Turns the text of a Slack Message into the Markdown that Confab shows. */
import { emojiOf } from "./emoji-names";

export interface SlackNames {
  person(key: string): string | undefined;
  channel(key: string): string | undefined;
}

/** Mark where something finished waits, so that no later step changes it. Private-use characters, removed from the text before. */
const OPEN = "\uE000";
const CLOSE = "\uE001";

const unescape = (text: string): string =>
  text.replace(/&(amp|lt|gt);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">" })[name]!);

/** Slack lets anyone with this token download the files of an export. */
export const withoutToken = (text: string): string =>
  text.replace(/\?t=xox[a-z]-[\w.%-]*&/g, "?").replace(/[?&]t=xox[a-z]-[\w.%-]*/g, "");

const linkTo = (address: string, label: string): string =>
  `[${withoutToken(label).replace(/[[\]\\*_~`]/g, "\\$&")}](${address})`;

/** `[label](url)`, or just the address when the label says the same and nothing that follows can join it. */
export function markdownLink(url: string, label: string, standsAlone = true): string {
  const address = withoutToken(url).replace(/\s/g, "%20").replaceAll("(", "%28").replaceAll(")", "%29");
  const text = label.replace(/\s+/g, " ").trim();
  return text === "" || text === url || `https://${text}` === url || `http://${text}` === url
    ? standsAlone
      ? address
      : linkTo(address, address)
    : linkTo(address, text);
}

/** What stands between `<` and `>`: a link, or the ID of somebody or something. */
function convertReference(reference: string, names: SlackNames, standsAlone: boolean): string {
  const bar = reference.indexOf("|");
  const target = bar === -1 ? reference : reference.slice(0, bar);
  const label = bar === -1 ? "" : unescape(reference.slice(bar + 1));
  const key = target.slice(1);
  switch (target[0]) {
    case "@":
      return `@${names.person(key) ?? (label.replace(/^@/, "") || "unknown")}`;
    case "#":
      return `#${label || (names.channel(key) ?? "unknown")}`;
    case "!":
      if (label !== "") {
        return label;
      }
      return /^(here|channel|everyone)$/.test(key) ? `@${key}` : key.startsWith("subteam^") ? "@group" : "";
  }
  const url = unescape(target);
  return /^https?:/i.test(url) ? markdownLink(url, label, standsAlone) : label || url.replace(/^(mailto|tel):/i, "");
}

/** `*bold*` and `~struck~`, which count only around words. */
const BOLD =
  /(^|[\s([{"'“‘_~>—-])\*(?=[^\s*])([^*\n]*)(?<=\S)\*(?=$|[\s)\]}"'”’.,!?:;_~—-])/gm;
const STRUCK =
  /(^|[\s([{"'“‘_*>—-])~(?=[^\s~])([^~\n]*)(?<=\S)~(?=$|[\s)\]}"'”’.,!?:;_*—-])/gm;
const EMOJI = /(?<![A-Za-z0-9]):([a-z0-9_+'-]+(?:::skin-tone-[2-6])?):/g;

export const convertEmoji = (text: string): string =>
  text.replace(EMOJI, (whole, name: string) => emojiOf(name) ?? whole);

export function slackToMarkdown(source: string, names: SlackNames): string {
  const kept: string[] = [];
  const keep = (text: string): string => `${OPEN}${kept.push(text) - 1}${CLOSE}`;
  /** Code has no formatting, but Slack marks the links in it all the same. */
  const code = (text: string): string =>
    withoutToken(unescape(text.replace(/<([^<>|]*)(?:\|([^<>]*))?>/g, (_, target: string, label?: string) => label ?? target)));

  const text = source
    .replace(/[\uE000\uE001]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n?```\n?([\s\S]*?)\n?```\n?/g, (whole, inner: string, at: number, all: string) => {
      const before = at === 0 ? "" : "\n";
      const after = at + whole.length === all.length ? "" : "\n";
      return `${before}${keep(`\`\`\`\n${code(inner)}\n\`\`\``)}${after}`;
    })
    .replace(/`([^`\n]+)`/g, (_, inner: string) => keep(`\`${code(inner)}\``))
    .replace(/<([^<>\n]+)>/g, (whole, reference: string, at: number, all: string) => {
      const next = all.slice(at + whole.length, at + whole.length + 8);
      return keep(convertReference(reference, names, /^[.,;:!?)]*(\s|$)/.test(next)));
    })
    .replace(BOLD, "$1**$2**")
    .replace(STRUCK, "$1~~$2~~")
    .replace(/^([ \t]*)[•◦▪]\uFE0E?[ \t]+/gm, "$1- ")
    // Everything after it is a quote.
    .replace(/^&gt;&gt;&gt;\s?([\s\S]*)/m, (_, rest: string) => rest.replace(/^/gm, "&gt; "));

  const restore = (value: string): string =>
    value.replace(/\uE000(\d+)\uE001/g, (_, index: string) => restore(kept[Number(index)]!));
  return withoutToken(restore(unescape(convertEmoji(text)))).trim();
}
