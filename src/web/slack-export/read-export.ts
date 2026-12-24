/**
 * Reads a Slack export: a ZIP file with `users.json`, `channels.json`, and for each public Channel a folder that has
 * one file of Messages per day. What Slack writes there isn't documented in full, so nothing about it is taken for granted.
 */
import {
  SLACK_IMPORT_NAME_MAX_LENGTH,
  SLACK_IMPORT_TEXT_MAX_LENGTH,
  SLACK_IMPORT_TOPIC_MAX_LENGTH,
  type SlackChannel,
  type SlackMessage,
  type SlackPerson,
  type SlackReaction,
} from "../../shared/slack-import";
import { emojiOf } from "./emoji-names";
import { convertEmoji, markdownLink, slackToMarkdown, withoutToken, type SlackNames } from "./text";
import { openZip, ZipError, type Zip } from "./zip";

export interface ExportedChannel extends SlackChannel {
  messages: number;
}

export interface SlackExport {
  /** Names the file, so that an interrupted import goes on with the same one. */
  source: string;
  people: SlackPerson[];
  channels: ExportedChannel[];
  messages: number;
  /** What stays out. `notices` are lines such as "Ada joined". */
  leftOut: { privateConversations: number; notices: number; files: number };
  /** The Messages of a Channel that are newer than `after`, oldest first, one day at a time. */
  readMessages(channel: string, after: string): AsyncGenerator<SlackMessage[]>;
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isObject) : []);
const object = (value: unknown): Raw => (isObject(value) ? value : {});
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const TS = /^\d{10}\.\d{6}$/;
const isTs = (value: string): boolean => TS.test(value);

/** One line of at most `max` characters, or null when nothing is left. */
function line(value: string, max: number): string | null {
  const clean = value.replace(/[\p{Cc}\s\u2028\u2029]+/gu, " ").trim();
  return [...clean].slice(0, max).join("").trim() || null;
}

const nameOf = (...candidates: unknown[]): string =>
  candidates.map((name) => line(withoutToken(text(name)), SLACK_IMPORT_NAME_MAX_LENGTH)).find((name) => name !== null) ??
  "Unknown person";

/** What people write. Everything else with a subtype is a notice, such as "Ada joined". */
const WRITTEN = new Set([
  "",
  "bot_message",
  "me_message",
  "file_share",
  "file_comment",
  "file_mention",
  "thread_broadcast",
  "reply_broadcast",
  "slackbot_response",
]);

/** The next possible time in a Channel. */
function nextTs(ts: string): string {
  const [seconds = "", micro = ""] = ts.split(".");
  const next = Number(micro) + 1;
  return next < 1_000_000
    ? `${seconds}.${String(next).padStart(6, "0")}`
    : `${Number(seconds) + 1}.000000`;
}

const FENCE = "```";

/**
 * Slack's limit is 40,000 characters. Cuts at a line or a word when there is one near. A code block that is cut ends in
 * one part and starts again in the next.
 */
export function splitText(value: string, max = SLACK_IMPORT_TEXT_MAX_LENGTH): string[] {
  const parts: string[] = [];
  let rest = [...value];
  while (rest.length > max) {
    const room = max - FENCE.length - 1;
    const head = rest.slice(0, room);
    const cut = [head.lastIndexOf("\n"), head.lastIndexOf(" ")].find((at) => at > max / 2) ?? room;
    const part = rest.slice(0, cut).join("");
    rest = rest.slice(cut);
    if ((part.match(/^```/gm) ?? []).length % 2 === 0) {
      parts.push(part);
      continue;
    }
    parts.push(`${part}\n${FENCE}`);
    if (rest[0] === "\n") {
      rest = rest.slice(1);
    }
    rest = rest.slice(0, 3).join("") === FENCE ? rest.slice(3) : [...`${FENCE}\n`, ...rest];
  }
  return [...parts, rest.join("")].map((part) => part.trim()).filter((part) => part !== "");
}

/** A short name for a bot's name, because one bot can post under many. */
function hashOf(value: string): string {
  let hash = 0x811c9dc5;
  for (const character of value) {
    hash = Math.imul(hash ^ character.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

const escape = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A piece of rich text, as Slack writes it in the text of a Message. */
function textOfPiece(piece: Raw): string {
  switch (piece.type) {
    case "link":
      return `<${escape(text(piece.url))}${text(piece.text) === "" ? "" : `|${escape(text(piece.text))}`}>`;
    case "user":
      return `<@${text(piece.user_id)}>`;
    case "channel":
      return `<#${text(piece.channel_id)}>`;
    case "usergroup":
      return `<!subteam^${text(piece.usergroup_id)}>`;
    case "broadcast":
      return `<!${text(piece.range)}>`;
    case "emoji":
      return `:${text(piece.name)}:`;
    default:
      return escape(text(piece.text));
  }
}

/** The text of a Message that has only `blocks`, as those of apps can. */
function textOfBlocks(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(textOfBlocks).filter((part) => part !== "").join("\n");
  }
  if (!isObject(value)) {
    return "";
  }
  if (/^rich_text_(section|quote|preformatted)$/.test(text(value.type))) {
    return objects(value.elements).map(textOfPiece).join("");
  }
  if (typeof value.text === "string") {
    return value.text;
  }
  return [value.text, value.fields, value.elements].map(textOfBlocks).filter((part) => part !== "").join("\n");
}

class ExportReader {
  readonly #people = new Map<string, SlackPerson>();
  readonly #used = new Set<string>();
  readonly #channelNames = new Map<string, string>();
  /** The files with the days of each Channel, in order. */
  readonly #days = new Map<string, string[]>();
  readonly #names: SlackNames = {
    person: (key) => this.#people.get(key)?.name,
    channel: (key) => this.#channelNames.get(key),
  };
  readonly leftOut: SlackExport["leftOut"] = { privateConversations: 0, notices: 0, files: 0 };

  constructor(
    private readonly zip: Zip,
    /** The folder that the export is in, when somebody packed it again. */
    private readonly folder: string,
  ) {}

  async #list(name: string): Promise<Raw[]> {
    const path = `${this.folder}${name}`;
    if (!this.zip.names.includes(path)) {
      return [];
    }
    return objects(this.#parse(await this.zip.readText(path), path));
  }

  #parse(json: string, path: string): unknown {
    try {
      return JSON.parse(json) as unknown;
    } catch {
      throw new ZipError(`${path} in the ZIP file can’t be read.`);
    }
  }

  async readDirectory(): Promise<SlackChannel[]> {
    for (const user of await this.#list("users.json")) {
      const profile = object(user.profile);
      if (KEY.test(text(user.id))) {
        this.#people.set(text(user.id), {
          key: text(user.id),
          name: nameOf(profile.display_name, profile.real_name, user.real_name, user.name),
          email: line(text(profile.email), 254),
        });
      }
    }
    for (const name of ["groups.json", "dms.json", "mpims.json"]) {
      this.leftOut.privateConversations += (await this.#list(name)).length;
    }
    const days = new Map<string, string[]>();
    for (const path of this.zip.names) {
      const match = /^(.*)\/\d{4}-\d{2}-\d{2}\.json$/.exec(path);
      if (match !== null) {
        days.set(match[1]!, [...(days.get(match[1]!) ?? []), path]);
      }
    }
    const channels = (await this.#list("channels.json")).filter(
      ({ id, is_private: isPrivate }) => KEY.test(text(id)) && isPrivate !== true,
    );
    for (const { id, name } of channels) {
      this.#channelNames.set(text(id), text(name));
    }
    return channels.map((channel) => {
      const key = text(channel.id);
      const paths = days.get(`${this.folder}${text(channel.name)}`) ?? days.get(`${this.folder}${key}`) ?? [];
      this.#days.set(key, paths.sort());
      const about = text(object(channel.topic).value) || text(object(channel.purpose).value);
      const topic = line(slackToMarkdown(about, this.#names, false), SLACK_IMPORT_TOPIC_MAX_LENGTH);
      return {
        key,
        name: line(text(channel.name), SLACK_IMPORT_NAME_MAX_LENGTH) ?? key,
        topic,
        created: isTs(`${String(channel.created)}.000000`) ? Number(channel.created) : 0,
        archived: channel.is_archived === true,
        // Only those whom a Member can be found for.
        members: strings(channel.members).filter((member) => (this.#people.get(member)?.email ?? null) !== null),
      };
    });
  }

  async *readDays(channel: string, count: boolean): AsyncGenerator<SlackMessage[]> {
    let last = "";
    // An export that somebody put together from others can have a Message twice.
    const seen = new Set<string>();
    for (const path of this.#days.get(channel) ?? []) {
      const messages: SlackMessage[] = [];
      const raw = objects(this.#parse(await this.zip.readText(path), path))
        .filter(({ ts }) => isTs(text(ts)))
        .sort((a, b) => (text(a.ts) < text(b.ts) ? -1 : 1));
      for (const entry of raw) {
        if (seen.has(text(entry.ts))) {
          continue;
        }
        seen.add(text(entry.ts));
        for (const message of this.#convert(entry, count)) {
          const ts = message.ts > last ? message.ts : nextTs(last);
          last = ts;
          messages.push({ ...message, ts });
        }
      }
      yield messages;
    }
  }

  #convert(raw: Raw, count: boolean): SlackMessage[] {
    if (!WRITTEN.has(text(raw.subtype)) || raw.hidden === true) {
      this.leftOut.notices += count ? 1 : 0;
      return [];
    }
    const files = objects(raw.files).filter(({ mode }) => mode !== "tombstone" && mode !== "hidden_by_limit");
    this.leftOut.files += count ? files.length : 0;
    const main = slackToMarkdown(text(raw.text) || textOfBlocks(raw.blocks), this.#names);
    const parts = splitText(
      [
        raw.subtype === "me_message" && main !== "" ? `_${main}_` : main,
        ...objects(raw.attachments).map((attachment) => this.#convertAttachment(attachment, main)),
        ...files.map((file) => {
          const name = text(file.title) || text(file.name) || "File";
          const url = text(file.permalink);
          return /^https:\/\//.test(url) ? markdownLink(url, name) : withoutToken(name);
        }),
      ]
        .filter((part) => part !== "")
        .join("\n"),
    );
    if (parts.length === 0) {
      return [];
    }
    const author = this.#authorOf(raw);
    const ts = text(raw.ts);
    const threadTs = isTs(text(raw.thread_ts)) && raw.thread_ts !== ts ? text(raw.thread_ts) : null;
    const editedTs = text(object(raw.edited).ts);
    let partTs = ts;
    return parts.map((part, index) => {
      partTs = index === 0 ? ts : nextTs(partTs);
      return {
        ts: partTs,
        threadTs,
        author,
        text: part,
        editedTs: isTs(editedTs) ? editedTs : null,
        reactions: index === 0 ? this.#reactionsOf(raw) : [],
      };
    });
  }

  /** What an app added below its text. A preview of a link isn't content, unless there is nothing else. */
  #convertAttachment(attachment: Raw, main: string): string {
    const url = text(attachment.from_url) || text(attachment.original_url);
    const convert = (value: unknown): string => slackToMarkdown(text(value), this.#names);
    if (attachment.is_share === true || attachment.is_msg_unfurl === true) {
      // Another Message, which the text need not link to.
      const author = line(withoutToken(text(attachment.author_name)), SLACK_IMPORT_NAME_MAX_LENGTH);
      const words = convert(attachment.text) || convert(attachment.fallback);
      return [
        [author, words].filter(Boolean).join(": ").replace(/^/gm, "> "),
        url === "" || main.includes(url) ? "" : markdownLink(url, ""),
      ]
        .filter((part) => part !== "")
        .join("\n");
    }
    if (url !== "") {
      return main === "" ? markdownLink(url, "") : "";
    }
    const title = text(attachment.title);
    const link = text(attachment.title_link);
    const lines = [
      convert(attachment.pretext),
      /^https?:\/\//.test(link) ? markdownLink(link, title) : convert(title),
      convert(attachment.text) || slackToMarkdown(textOfBlocks(attachment.blocks), this.#names),
      ...objects(attachment.fields).map((field) =>
        [convert(field.title), convert(field.value)].filter((part) => part !== "").join(": "),
      ),
    ].filter((part) => part !== "");
    return lines.length > 0 ? lines.join("\n") : convert(attachment.fallback);
  }

  #authorOf(raw: Raw): string {
    const bot = object(raw.bot_profile);
    const user = text(raw.user) || text(object(raw.comment).user);
    const botId = text(raw.bot_id) || text(bot.id);
    const givenName = text(raw.username);
    if (raw.subtype !== "bot_message" && KEY.test(user) && !(botId !== "" && givenName !== "")) {
      if (!this.#people.has(user)) {
        // Somebody of another company, in a Channel that is shared with it.
        const profile = object(raw.user_profile);
        this.#add(user, nameOf(profile.display_name, profile.real_name, profile.name));
      }
      this.#used.add(user);
      return user;
    }
    const name = nameOf(convertEmoji(givenName), bot.name, "Bot");
    const key = `${KEY.test(botId) ? botId.slice(0, 40) : "bot"}.${hashOf(name)}`;
    this.#add(key, name);
    this.#used.add(key);
    return key;
  }

  #add(key: string, name: string): void {
    if (!this.#people.has(key)) {
      this.#people.set(key, { key, name, email: null });
    }
  }

  #reactionsOf(raw: Raw): SlackReaction[] {
    return objects(raw.reactions).flatMap((reaction) => {
      const name = text(reaction.name);
      const people = strings(reaction.users).filter((key) => this.#people.has(key));
      for (const key of people) {
        this.#used.add(key);
      }
      // One that isn't Slack's own can be a Custom emoji here, which the server knows.
      return people.length === 0 ? [] : [{ emoji: emojiOf(name) ?? `:${name}:`, people }];
    });
  }

  /** Those who wrote or reacted, and those in a Channel who can be Members here. */
  people(channels: readonly SlackChannel[]): SlackPerson[] {
    const wanted = new Set([...this.#used, ...channels.flatMap(({ members }) => members)]);
    return [...this.#people.values()].filter(({ key }) => wanted.has(key));
  }
}

/**
 * Reads the whole file once, so that the Admin can see what is in it before anything is sent. `onProgress` gets how
 * much of it is done, from 0 to 1.
 */
export async function readSlackExport(
  file: Blob,
  onProgress: (done: number) => void,
  signal: AbortSignal,
): Promise<SlackExport> {
  const zip = await openZip(file);
  const directory = zip.names
    .filter((name) => /(^|\/)channels\.json$/.test(name) && !name.startsWith("__MACOSX/"))
    .sort((a, b) => a.length - b.length)[0];
  if (directory === undefined) {
    throw new ZipError("This is not a Slack export: it has no list of public channels (channels.json).");
  }
  const reader = new ExportReader(zip, directory.slice(0, -"channels.json".length));
  const found = await reader.readDirectory();
  const channels: ExportedChannel[] = [];
  for (const [index, channel] of found.entries()) {
    let messages = 0;
    let first = 0;
    for await (const day of reader.readDays(channel.key, true)) {
      signal.throwIfAborted();
      first ||= Number(day[0]?.ts.slice(0, 10) ?? 0);
      messages += day.length;
    }
    // One without a date is as old as its first Message.
    channels.push({ ...channel, created: channel.created || first || 1_400_000_000, messages });
    onProgress((index + 1) / found.length);
  }
  return {
    source: zip.id,
    people: reader.people(channels),
    channels,
    messages: channels.reduce((sum, channel) => sum + channel.messages, 0),
    leftOut: reader.leftOut,
    async *readMessages(channel, after) {
      for await (const day of reader.readDays(channel, false)) {
        const rest = day.filter(({ ts }) => ts > after);
        if (rest.length > 0) {
          yield rest;
        }
      }
    },
  };
}
