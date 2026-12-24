/** Bots: programs outside Confab that take part in Channels under a name of their own. */
import type { MessageAuthor } from "./api";
import { validateDisplayName, validateNewHandle } from "./validation";

export const MAX_BOTS_PER_MEMBER = 10;
/** An open wait holds the server's shutdown for as long as it lasts. */
export const MAX_BOT_WAIT_SECONDS = 10;

/** What a bot reads in its Channels: what mentions it and the Threads it takes part in, or everything. */
export const BOT_READS = ["mentions", "all"] as const;
export type BotReads = (typeof BOT_READS)[number];

/** IDs of bots start with this, and IDs of people and webhooks never do. */
export const BOT_ID_PREFIX = "bot";

/** Whether a User is a bot, also one that was stopped since. */
export function isBot(userId: string): boolean {
  return userId.startsWith(`${BOT_ID_PREFIX}_`);
}

/** For what only people have, such as a password or a DM. */
export const isPerson = (userId: string): boolean => !isBot(userId);

/** A bot that was not stopped. A stopped one is in no list, and never comes back. */
export interface Bot extends MessageAuthor {
  /** Its maker. It can only be where they are. */
  createdBy: MessageAuthor;
  createdAt: string;
  /** Its key ended because its maker's password changed. A new key starts it again. */
  needsKey: boolean;
  reads: BotReads;
}

/** Response of GET /api/bots (the Member's own) and GET /api/admin/bots (everyone's). */
export interface BotListResponse {
  bots: Bot[];
}

/** The only answer that holds the key. Confab stores no more than its hash. */
export interface BotKeyResponse {
  bot: Bot;
  key: string;
}

export interface BotResponse {
  bot: Bot;
}

export interface StopBotResponse {
  botId: string;
}

/** A Channel that the bot is in, as GET /api/bot/channels tells its program. */
export interface BotChannel {
  id: string;
  name: string;
}

export interface BotChannelsResponse {
  channels: BotChannel[];
}

/** What the program gets for a Message it posted. */
export interface BotMessageResponse {
  message: {
    id: string;
    channelId: string;
    /** The Message whose Thread it is in, or null in the Channel itself. */
    threadId: string | null;
    createdAt: string;
  };
}

/** A Message as a bot reads it. */
export interface BotReadMessage {
  id: string;
  channelId: string;
  /** The Message whose Thread it is in, or null in the Channel itself. */
  threadId: string | null;
  author: { id: string; handle: string; displayName: string; kind: "person" | "webhook" | "bot" };
  text: string;
  createdAt: string;
  /** It mentions this bot by its Handle. */
  mentionsBot: boolean;
  /** An Admin imported it from Slack, so Confab can't know whether its author wrote it. */
  fromSlack: boolean;
}

/** Response of POST /api/bot/updates. */
export interface BotUpdatesResponse {
  /** New Messages, oldest first in each Channel. Never the bot's own. */
  messages: BotReadMessage[];
  /** Sent as `after` in the next request, it says that these were handled. Null when nothing is new. */
  cursor: string | null;
}

/** Response of GET /api/bot/messages/:messageId/thread: its root and newest Replies, oldest first. */
export interface BotThreadResponse {
  messages: BotReadMessage[];
}

export type BotInputResult =
  | { ok: true; value: { displayName: string; handle: string } }
  | { ok: false; fields: Record<string, string> };

/** Validates the name and Handle of a new bot. The password and code are validated apart. */
export function validateBotInput(raw: Record<string, unknown>): BotInputResult {
  const displayName = validateDisplayName(typeof raw.displayName === "string" ? raw.displayName : "");
  const handle = validateNewHandle(typeof raw.handle === "string" ? raw.handle : "");
  if (displayName.ok && handle.ok) {
    return { ok: true, value: { displayName: displayName.value, handle: handle.value } };
  }
  return {
    ok: false,
    fields: {
      ...(displayName.ok ? {} : { displayName: displayName.message }),
      ...(handle.ok ? {} : { handle: handle.message }),
    },
  };
}
