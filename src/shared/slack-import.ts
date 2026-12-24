/** Importing the public Channels of a Slack export (ADR-0020). An Admin's browser reads the file and sends it in parts. */
import { characterLength } from "./validation";

export const SLACK_IMPORT_MAX_PEOPLE = 200;
export const SLACK_IMPORT_MAX_CHANNELS = 50;
export const SLACK_IMPORT_MAX_MESSAGES = 200;
export const SLACK_IMPORT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const SLACK_IMPORT_TEXT_MAX_LENGTH = 10_000;
export const SLACK_IMPORT_NAME_MAX_LENGTH = 80;
export const SLACK_IMPORT_TOPIC_MAX_LENGTH = 250;

/** IDs of people who are only known from an import start with this. They have no Membership. */
export const IMPORTED_PERSON_ID_PREFIX = "imp";
export const isImportedPerson = (userId: string): boolean =>
  userId.startsWith(`${IMPORTED_PERSON_ID_PREFIX}_`);

/** No other ID has a dot, so nothing else starts with this. */
export const IMPORTED_MESSAGE_ID_PREFIX = "msg_imp.";
export const isImportedMessage = (messageId: string): boolean =>
  messageId.startsWith(IMPORTED_MESSAGE_ID_PREFIX);

/** Slack's ID of a person, bot, or Channel. */
const KEY = /^[A-Za-z0-9._-]{1,64}$/;
/** Slack's time of a Message, which is also its ID in the Channel: seconds and microseconds. */
const TS = /^\d{10}\.\d{6}$/;
const SOURCE = /^[0-9a-f]{64}$/;

export interface SlackPerson {
  key: string;
  name: string;
  /** Finds the Member with this address. It isn't stored. */
  email: string | null;
}

export interface SlackChannel {
  key: string;
  name: string;
  topic: string | null;
  /** Unix time in seconds. */
  created: number;
  archived: boolean;
  /** Keys of people. Those who are Members here join the Channel. */
  members: string[];
}

export interface SlackReaction {
  emoji: string;
  /** Keys of people. */
  people: string[];
}

export interface SlackMessage {
  ts: string;
  /** The `ts` of the Message whose Thread this one is in. */
  threadTs: string | null;
  /** Key of a person. */
  author: string;
  text: string;
  editedTs: string | null;
  reactions: SlackReaction[];
}

/**
 * Nobody sees an import before it is `published`. While it is `publishing` or `removing`, that has to be
 * asked again until it is done.
 */
export type SlackImportStatus = "importing" | "publishing" | "published" | "removing";

export interface SlackImportChannel {
  key: string;
  slug: string;
  messages: number;
  /** The newest Message that arrived; an interrupted import goes on after it. Empty when there is none. */
  lastTs: string;
}

export interface SlackImport {
  id: string;
  /** Names the export file, so that the same one is found again: a SHA-256 hash that the browser makes. */
  source: string;
  status: SlackImportStatus;
  createdAt: string;
  /** When publishing began. */
  publishedAt: string | null;
  /** How many people are in it, and how many of them are Members here. */
  people: number;
  matched: number;
  channels: SlackImportChannel[];
}

export interface SlackImportListResponse {
  imports: SlackImport[];
}
export interface SlackImportResponse {
  import: SlackImport;
}
export interface SlackImportMessagesResponse {
  channel: SlackImportChannel;
}
export interface SlackImportRemoveResponse {
  /** Whether nothing is left. Otherwise ask again. */
  done: boolean;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; fields: Record<string, string> };

type Raw = Record<string, unknown>;
const isObject = (raw: unknown): raw is Raw =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);
const isKey = (raw: unknown): raw is string => typeof raw === "string" && KEY.test(raw);
const isTs = (raw: unknown): raw is string => typeof raw === "string" && TS.test(raw);
const isText = (raw: unknown, max: number): raw is string =>
  typeof raw === "string" && raw.trim() !== "" && characterLength(raw) <= max;
const isLine = (raw: unknown, max: number): raw is string =>
  isText(raw, max) && !/[\p{Cc}\u2028\u2029]/u.test(raw);

const isPerson = (raw: unknown): raw is SlackPerson =>
  isObject(raw) &&
  isKey(raw.key) &&
  isLine(raw.name, SLACK_IMPORT_NAME_MAX_LENGTH) &&
  (raw.email === null || isLine(raw.email, 254));

const isChannel = (raw: unknown): raw is SlackChannel =>
  isObject(raw) &&
  isKey(raw.key) &&
  isLine(raw.name, SLACK_IMPORT_NAME_MAX_LENGTH) &&
  (raw.topic === null || isLine(raw.topic, SLACK_IMPORT_TOPIC_MAX_LENGTH)) &&
  Number.isInteger(raw.created) &&
  isTs(`${String(raw.created)}.000000`) &&
  typeof raw.archived === "boolean" &&
  Array.isArray(raw.members) &&
  raw.members.every(isKey);

const isReaction = (raw: unknown): raw is SlackReaction =>
  isObject(raw) &&
  typeof raw.emoji === "string" &&
  Array.isArray(raw.people) &&
  raw.people.every(isKey);

const isMessage = (raw: unknown): raw is SlackMessage =>
  isObject(raw) &&
  isTs(raw.ts) &&
  (raw.threadTs === null || isTs(raw.threadTs)) &&
  isKey(raw.author) &&
  isText(raw.text, SLACK_IMPORT_TEXT_MAX_LENGTH) &&
  (raw.editedTs === null || isTs(raw.editedTs)) &&
  Array.isArray(raw.reactions) &&
  raw.reactions.every(isReaction);

function readList<T>(
  raw: Raw,
  field: string,
  max: number,
  isItem: (item: unknown) => item is T,
): Parsed<T[]> {
  const list = raw[field];
  if (!Array.isArray(list) || list.length === 0 || list.length > max) {
    return { ok: false, fields: { [field]: `Must be a list of 1 to ${max}.` } };
  }
  const wrong = list.findIndex((item) => !isItem(item));
  return wrong === -1
    ? { ok: true, value: list as T[] }
    : { ok: false, fields: { [field]: `Entry ${wrong} is not valid.` } };
}

export const readSlackImportSource = ({ source }: Raw): Parsed<string> =>
  typeof source === "string" && SOURCE.test(source)
    ? { ok: true, value: source }
    : {
        ok: false,
        fields: { source: "Must be a SHA-256 hash in hexadecimal." },
      };

export const readSlackPeople = (raw: Raw): Parsed<SlackPerson[]> =>
  readList(raw, "people", SLACK_IMPORT_MAX_PEOPLE, isPerson);

export const readSlackChannels = (raw: Raw): Parsed<SlackChannel[]> =>
  readList(raw, "channels", SLACK_IMPORT_MAX_CHANNELS, isChannel);

/** Messages of one Channel, the oldest first. */
export function readSlackMessages(raw: Raw): Parsed<{ channel: string; messages: SlackMessage[] }> {
  if (!isKey(raw.channel)) {
    return { ok: false, fields: { channel: "Must be the key of a Channel." } };
  }
  const messages = readList(raw, "messages", SLACK_IMPORT_MAX_MESSAGES, isMessage);
  if (!messages.ok) {
    return messages;
  }
  // The digits of a `ts` always number the same, so text order is time order.
  if (messages.value.some(({ ts }, index, all) => index > 0 && ts <= all[index - 1]!.ts)) {
    return {
      ok: false,
      fields: { messages: "Must be in the order of their ts, each one once." },
    };
  }
  return {
    ok: true,
    value: { channel: raw.channel, messages: messages.value },
  };
}

export const slackTimeMs = (ts: string): number => Math.floor(Number(ts) * 1000);

/** Letters that Unicode doesn't take apart. */
const LETTERS: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  ł: "l",
  đ: "d",
};

/** Slack allows more letters in a Channel's name than Confab does. */
export function slugFromSlack(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[ßæœøłđ]/g, (letter) => LETTERS[letter]!)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 50)
    .replace(/-$/, "");
  return slug === "" ? "channel" : slug;
}
