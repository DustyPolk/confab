/**
 * Importing a Slack export into the Workspace DO database (ADR-0020).
 *
 * Callers run each function inside one DO `transactionSync`. An import comes in many requests, so
 * that no single one holds up the server. Its Channels are private and without members until it is
 * published, which hides them from everyone through the same access checks as any private Channel.
 *
 * Everything can be sent again after a lost answer: people and Channels are found by Slack's IDs, and
 * Messages up to the newest one that a Channel has are left out.
 */
import {
  IMPORTED_MESSAGE_ID_PREFIX,
  isImportedPerson,
  slackTimeMs,
  slugFromSlack,
  type SlackChannel,
  type SlackImport,
  type SlackImportChannel,
  type SlackImportStatus,
  type SlackMessage,
  type SlackPerson,
} from "../../shared/slack-import";
import { isBot } from "../../shared/bots";
import { RESERVED_CHANNEL_SLUG } from "../../shared/validation";
import { validateReactionEmoji } from "../../shared/reactions";
import { isActiveAdmin, isActiveMember } from "./auth";
import { isSlugTaken, takeOverPreviousSlug } from "./channels";
import type { RateLimited } from "./channel-content";
import {
  channelCreateRateLimitBucket,
  consumeRateLimit,
  wouldAllowRateLimits,
  type RateLimitOptions,
} from "./rate-limit";
import { initializeConversationReadPosition, registerThreadParticipant } from "./read-state";
import { indexMessageForSearch } from "./search-index";
import type { DomainSqlStorage } from "./sql-storage";
import { NO_PASSWORD } from "./webhooks";

/** How much one request publishes or removes. */
const CHANNELS_AT_ONCE = 20;
const MESSAGES_AT_ONCE = 500;
const PEOPLE_AT_ONCE = 100;
/** The database refuses more on one Message. */
const MAX_DISTINCT_REACTIONS = 50;

type Refused = { status: "forbidden" | "not_found" };
/** The import is already at a later step, such as published. */
type WrongStep = { status: "wrong_step"; is: SlackImportStatus };

export interface SlackImportRef {
  actingUserId: string;
  importId: string;
}

type ImportRow = {
  id: string;
  source: string;
  status: SlackImportStatus;
  created_at: string;
  published_at: string | null;
  people: number;
  matched: number;
};

type ChannelRow = {
  slack_key: string;
  conversation_id: string;
  slug: string;
  messages: number;
  last_ts: string;
};

const CHANNEL_SELECT = `SELECT i.slack_key, i.conversation_id, c.slug, i.messages, i.last_ts
  FROM slack_import_channels i
  JOIN channels c ON c.conversation_id = i.conversation_id`;

const toChannel = (row: ChannelRow): SlackImportChannel => ({
  key: row.slack_key,
  slug: row.slug,
  messages: Number(row.messages),
  lastTs: row.last_ts,
});

function readImports(sql: DomainSqlStorage, importId: string | null): SlackImport[] {
  return sql
    .exec<ImportRow>(
      `SELECT i.id, i.source, i.status, i.created_at, i.published_at,
              (SELECT COUNT(*) FROM slack_import_people p WHERE p.import_id = i.id) AS people,
              (SELECT COUNT(*) FROM slack_import_people p JOIN memberships m ON m.user_id = p.user_id
                WHERE p.import_id = i.id) AS matched
         FROM slack_imports i
        WHERE ? IS NULL OR i.id = ?
        ORDER BY i.created_at DESC, i.id`,
      importId,
      importId,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      source: row.source,
      status: row.status,
      createdAt: row.created_at,
      publishedAt: row.published_at,
      people: Number(row.people),
      matched: Number(row.matched),
      channels: sql
        .exec<ChannelRow>(`${CHANNEL_SELECT} WHERE i.import_id = ? ORDER BY c.slug`, row.id)
        .toArray()
        .map(toChannel),
    }));
}

function requireImport(sql: DomainSqlStorage, importId: string): SlackImport {
  const found = readImports(sql, importId)[0];
  if (found === undefined) {
    throw new Error("A write to a Slack import did not leave a readable one.");
  }
  return found;
}

/** Whether the Admin may do something that belongs to this step of the import. */
function admit(
  sql: DomainSqlStorage,
  { actingUserId, importId }: SlackImportRef,
  steps: readonly SlackImportStatus[],
): { status: "ok"; is: SlackImportStatus } | Refused | WrongStep {
  if (!isActiveAdmin(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const row = sql
    .exec<{
      status: SlackImportStatus;
    }>("SELECT status FROM slack_imports WHERE id = ?", importId)
    .toArray()[0];
  if (row === undefined) {
    return { status: "not_found" };
  }
  return {
    status: steps.includes(row.status) ? "ok" : "wrong_step",
    is: row.status,
  };
}

const setStatus = (sql: DomainSqlStorage, importId: string, status: SlackImportStatus): void => {
  sql.exec("UPDATE slack_imports SET status = ? WHERE id = ?", status, importId);
};

export type ListSlackImportsResult = { status: "ok"; imports: SlackImport[] } | Refused;

/** The newest first. */
export function listSlackImports(
  sql: DomainSqlStorage,
  actingUserId: string,
): ListSlackImportsResult {
  return isActiveAdmin(sql, actingUserId)
    ? { status: "ok", imports: readImports(sql, null) }
    : { status: "forbidden" };
}

export type StartSlackImportResult =
  | { status: "ok"; import: SlackImport }
  | Refused
  | { status: "other_unfinished" };

/** Starts an import, or finds the one of the same file. Only one can be unfinished. */
export function startSlackImport(
  sql: DomainSqlStorage,
  { actingUserId, importId, source }: SlackImportRef & { source: string },
  nowMs: number,
): StartSlackImportResult {
  if (!isActiveAdmin(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const same = sql
    .exec<{
      id: string;
    }>("SELECT id FROM slack_imports WHERE source = ?", source)
    .toArray()[0];
  if (same !== undefined) {
    return { status: "ok", import: requireImport(sql, same.id) };
  }
  if (
    sql.exec("SELECT 1 AS found FROM slack_imports WHERE status != 'published'").toArray().length >
    0
  ) {
    return { status: "other_unfinished" };
  }
  sql.exec(
    "INSERT INTO slack_imports (id, source, status, created_by, created_at) VALUES (?, ?, 'importing', ?, ?)",
    importId,
    source,
    actingUserId,
    new Date(nowMs).toISOString(),
  );
  return { status: "ok", import: requireImport(sql, importId) };
}

export type AddToSlackImportResult = { status: "ok"; import: SlackImport } | Refused | WrongStep;

/**
 * Adds people. One whose email address a Member has is that Member. Everyone else gets a row in
 * `users`, because every Message needs an author there. Like a webhook's, it has no Membership and no
 * password, so it can't sign in, be mentioned, or be listed as a person.
 */
export function addSlackPeople(
  sql: DomainSqlStorage,
  input: SlackImportRef & {
    people: readonly SlackPerson[];
    newUserId: () => string;
  },
  nowMs: number,
): AddToSlackImportResult {
  const access = admit(sql, input, ["importing"]);
  if (access.status !== "ok") {
    return access;
  }
  const now = new Date(nowMs).toISOString();
  for (const { key, name, email } of input.people) {
    if (personOf(sql, input.importId, key) !== null) {
      continue;
    }
    const member =
      email === null
        ? undefined
        : sql
            .exec<{ id: string }>(
              "SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = ?",
              email.trim().toLowerCase(),
            )
            .toArray()
            .find(({ id }) => !isBot(id));
    const userId = member?.id ?? input.newUserId();
    if (member === undefined) {
      const handle = userId.toLowerCase();
      sql.exec(
        `INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        userId,
        `${handle}@import.invalid`,
        handle,
        name.trim(),
        NO_PASSWORD,
        now,
        now,
      );
    }
    sql.exec(
      "INSERT INTO slack_import_people (import_id, slack_key, user_id) VALUES (?, ?, ?)",
      input.importId,
      key,
      userId,
    );
  }
  return { status: "ok", import: requireImport(sql, input.importId) };
}

function personOf(sql: DomainSqlStorage, importId: string, key: string): string | null {
  return (
    sql
      .exec<{
        user_id: string;
      }>(
        "SELECT user_id FROM slack_import_people WHERE import_id = ? AND slack_key = ?",
        importId,
        key,
      )
      .toArray()[0]?.user_id ?? null
  );
}

/** Whether a Channel has the name that the Admin can't see. Those of an import that isn't published are the Admin's own. */
function isHiddenSlug(sql: DomainSqlStorage, slug: string, userId: string): boolean {
  return (
    sql
      .exec(
        `SELECT 1 AS found FROM channels c
          WHERE c.slug = ? AND c.visibility = 'private'
            AND NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.conversation_id = c.conversation_id AND m.user_id = ?)
            AND NOT EXISTS (
              SELECT 1 FROM slack_import_channels i JOIN slack_imports s ON s.id = i.import_id
               WHERE i.conversation_id = c.conversation_id AND s.status != 'published')`,
        slug,
        userId,
      )
      .toArray().length > 0
  );
}

/**
 * A free name. Another name than Slack's can tell that a private Channel exists, so each of those counts against
 * the limit for creating Channels. A wrong guess costs nothing, so this limits what an Admin learns, not how many
 * names they try (SECURITY.md, "Known limits").
 */
function freeSlug(
  sql: DomainSqlStorage,
  name: string,
  countHidden: (slug: string) => RateLimited | null,
): string | RateLimited {
  const base = slugFromSlack(name);
  for (let attempt = 0; ; attempt += 1) {
    const suffix = attempt === 0 ? "" : attempt === 1 ? "-slack" : `-slack-${attempt}`;
    const slug = `${base.slice(0, 50 - suffix.length).replace(/-$/, "")}${suffix}`;
    if (slug !== RESERVED_CHANNEL_SLUG && !isSlugTaken(sql, slug)) {
      return slug;
    }
    const limited = countHidden(slug);
    if (limited !== null) {
      return limited;
    }
  }
}

/** Adds Channels, always new ones. Who joins them has to be among the people already. */
export function addSlackChannels(
  sql: DomainSqlStorage,
  input: SlackImportRef & {
    channels: readonly SlackChannel[];
    newConversationId: () => string;
    channelCreateLimit: Omit<RateLimitOptions, "bucket">;
  },
  nowMs: number,
): AddToSlackImportResult | RateLimited {
  const access = admit(sql, input, ["importing"]);
  if (access.status !== "ok") {
    return access;
  }
  const limit = { bucket: channelCreateRateLimitBucket(input.actingUserId), ...input.channelCreateLimit };
  /** Null while the limit isn't reached. */
  const count = (): RateLimited | null => {
    const { allowed, retryAfterSeconds } = consumeRateLimit(sql, limit, nowMs);
    return allowed ? null : { status: "rate_limited", retryAfterSeconds };
  };
  const countHidden = (slug: string): RateLimited | null =>
    isHiddenSlug(sql, slug, input.actingUserId) ? count() : null;
  for (const channel of input.channels) {
    if (findChannel(sql, input.importId, channel.key) !== null) {
      continue;
    }
    // Once the limit is reached, a free name is refused like a taken one. Otherwise the refusal would tell.
    const refused = wouldAllowRateLimits(sql, [limit], nowMs) ? null : count();
    const slug = refused ?? freeSlug(sql, channel.name, countHidden);
    if (typeof slug !== "string") {
      // The Channels before it stay, and the others can be sent again later.
      return slug;
    }
    const conversationId = input.newConversationId();
    const createdAt = new Date(Math.min(channel.created * 1000, nowMs)).toISOString();
    sql.exec(
      "INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)",
      conversationId,
      createdAt,
    );
    sql.exec(
      `INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at, topic)
       VALUES (?, ?, 'private', 0, ?, ?)`,
      conversationId,
      slug,
      createdAt,
      channel.topic?.trim() ?? null,
    );
    const members = new Set(
      channel.members
        .map((key) => personOf(sql, input.importId, key))
        .filter((userId) => userId !== null && isActiveMember(sql, userId)),
    );
    sql.exec(
      `INSERT INTO slack_import_channels (import_id, slack_key, conversation_id, archived, members)
       VALUES (?, ?, ?, ?, ?)`,
      input.importId,
      channel.key,
      conversationId,
      channel.archived ? 1 : 0,
      JSON.stringify([...members]),
    );
  }
  return { status: "ok", import: requireImport(sql, input.importId) };
}

function findChannel(sql: DomainSqlStorage, importId: string, key: string): ChannelRow | null {
  return (
    sql
      .exec<ChannelRow>(
        `${CHANNEL_SELECT} WHERE i.import_id = ? AND i.slack_key = ?`,
        importId,
        key,
      )
      .toArray()[0] ?? null
  );
}

/** A Conversation's Messages come from one export only, so this names each one, and finds the root of a Thread. */
const messageIdOf = (conversationId: string, ts: string): string =>
  `${IMPORTED_MESSAGE_ID_PREFIX}${conversationId.replace(/^[^_]*_/, "")}.${ts.replace(".", "")}`;

export type AddSlackMessagesResult =
  | { status: "ok"; channel: SlackImportChannel }
  | Refused
  | WrongStep
  | { status: "channel_not_found" }
  | { status: "unknown_person"; key: string };

/**
 * Adds Messages to the end of a Channel, the oldest first. Nobody is alerted, and nothing counts as
 * mentioned or unread. A Reply whose root isn't in the export becomes a Message of the Channel.
 */
export function addSlackMessages(
  sql: DomainSqlStorage,
  input: SlackImportRef & {
    channel: string;
    messages: readonly SlackMessage[];
  },
  nowMs: number,
): AddSlackMessagesResult {
  const access = admit(sql, input, ["importing"]);
  if (access.status !== "ok") {
    return access;
  }
  const channel = findChannel(sql, input.importId, input.channel);
  if (channel === null) {
    return { status: "channel_not_found" };
  }
  const messages = input.messages.filter(({ ts }) => ts > channel.last_ts);
  const people = new Map<string, string | null>();
  const find = (key: string): string | null => {
    if (!people.has(key)) {
      people.set(key, personOf(sql, input.importId, key));
    }
    return people.get(key) ?? null;
  };
  // Asked before anything is written, because a refusal doesn't undo what the transaction did.
  const unknown = messages.find(({ author }) => find(author) === null);
  if (unknown !== undefined) {
    return { status: "unknown_person", key: unknown.author };
  }
  const conversationId = channel.conversation_id;
  let sequence = Number(channel.messages);
  for (const message of messages) {
    sequence += 1;
    insertMessage(sql, {
      conversationId,
      message,
      sequence,
      authorId: find(message.author)!,
      find,
      nowMs,
    });
  }
  sql.exec("UPDATE conversations SET last_sequence = ? WHERE id = ?", sequence, conversationId);
  sql.exec(
    "UPDATE slack_import_channels SET messages = ?, last_ts = ? WHERE conversation_id = ?",
    sequence,
    messages.at(-1)?.ts ?? channel.last_ts,
    conversationId,
  );
  return {
    status: "ok",
    channel: toChannel(findChannel(sql, input.importId, input.channel)!),
  };
}

function insertMessage(
  sql: DomainSqlStorage,
  {
    conversationId,
    message,
    sequence,
    authorId,
    find,
    nowMs,
  }: {
    conversationId: string;
    message: SlackMessage;
    sequence: number;
    authorId: string;
    find: (key: string) => string | null;
    nowMs: number;
  },
): void {
  const id = messageIdOf(conversationId, message.ts);
  const threadId =
    message.threadTs === null || message.threadTs === message.ts
      ? null
      : messageIdOf(conversationId, message.threadTs);
  const rootId =
    threadId !== null &&
    sql
      .exec("SELECT 1 AS found FROM messages WHERE id = ? AND root_message_id IS NULL", threadId)
      .toArray().length > 0
      ? threadId
      : null;
  // Never in the future, whatever the file says.
  const timeOf = (ts: string): string => new Date(Math.min(slackTimeMs(ts), nowMs)).toISOString();
  const createdAt = timeOf(message.ts);
  sql.exec(
    `INSERT INTO messages (
       id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at, edited_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    conversationId,
    authorId,
    sequence,
    message.text,
    id,
    rootId,
    createdAt,
    message.editedTs === null ? null : timeOf(message.editedTs),
  );
  indexMessageForSearch(sql, {
    messageId: id,
    conversationId,
    body: message.text,
    hasAttachments: false,
  });
  if (isActiveMember(sql, authorId)) {
    registerThreadParticipant(sql, {
      rootMessageId: rootId ?? id,
      conversationId,
      userId: authorId,
      source: rootId === null ? "root_author" : "reply_author",
      readSequence: sequence,
      nowMs,
    });
  }
  if (rootId !== null) {
    sql.exec("UPDATE messages SET thread_version = thread_version + 1 WHERE id = ?", rootId);
    sql.exec(
      "UPDATE thread_participants SET read_sequence = ? WHERE root_message_id = ?",
      sequence,
      rootId,
    );
  }
  insertReactions(sql, { id, conversationId, message, createdAt, find });
}

/** Leaves out an emoji that Confab doesn't have, and people who aren't in the export. */
function insertReactions(
  sql: DomainSqlStorage,
  {
    id,
    conversationId,
    message,
    createdAt,
    find,
  }: {
    id: string;
    conversationId: string;
    message: SlackMessage;
    createdAt: string;
    find: (key: string) => string | null;
  },
): void {
  const byEmoji = new Map<string, Set<string>>();
  for (const { emoji, people } of message.reactions) {
    const isKnown =
      validateReactionEmoji(emoji).ok &&
      (!emoji.startsWith(":") ||
        sql
          .exec("SELECT 1 AS found FROM custom_emoji WHERE ':' || name || ':' = ?", emoji)
          .toArray().length > 0);
    const userIds = isKnown ? people.map(find).filter((userId) => userId !== null) : [];
    if (userIds.length > 0 && (byEmoji.has(emoji) || byEmoji.size < MAX_DISTINCT_REACTIONS)) {
      byEmoji.set(emoji, new Set([...(byEmoji.get(emoji) ?? []), ...userIds]));
    }
  }
  for (const [emoji, userIds] of byEmoji) {
    for (const userId of userIds) {
      sql.exec(
        `INSERT INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        id,
        conversationId,
        userId,
        emoji,
        createdAt,
      );
    }
  }
}

/** A Channel that these Users see from now on, or no longer do. */
export interface SlackChannelChange {
  conversationId: string;
  userIds: string[];
}

export type PublishSlackImportResult =
  | {
      status: "ok";
      import: SlackImport;
      changes: SlackChannelChange[];
      tookSlugFrom: string[];
    }
  | Refused
  | WrongStep;

/**
 * Lets everyone see some of the Channels, and those who were in them on Slack join. To be asked until
 * the import is `published`. After the first time nothing can be added to it.
 */
export function publishSlackImport(
  sql: DomainSqlStorage,
  input: SlackImportRef,
  nowMs: number,
): PublishSlackImportResult {
  const access = admit(sql, input, ["importing", "publishing", "published"]);
  if (access.status !== "ok") {
    return access;
  }
  const changes: SlackChannelChange[] = [];
  const tookSlugFrom: string[] = [];
  if (access.is !== "published") {
    const now = new Date(nowMs).toISOString();
    sql.exec(
      "UPDATE slack_imports SET status = 'publishing', published_at = COALESCE(published_at, ?) WHERE id = ?",
      now,
      input.importId,
    );
    const waiting = sql
      .exec<{
        conversation_id: string;
        slug: string;
        archived: number;
        members: string;
      }>(
        `SELECT i.conversation_id, c.slug, i.archived, i.members
           FROM slack_import_channels i
           JOIN channels c ON c.conversation_id = i.conversation_id
          WHERE i.import_id = ? AND c.visibility = 'private'
          ORDER BY c.slug
          LIMIT ?`,
        input.importId,
        CHANNELS_AT_ONCE,
      )
      .toArray();
    for (const { conversation_id: conversationId, slug, archived, members } of waiting) {
      sql.exec(
        "UPDATE channels SET visibility = 'public', archived_at = ? WHERE conversation_id = ?",
        Number(archived) === 1 ? now : null,
        conversationId,
      );
      tookSlugFrom.push(...takeOverPreviousSlug(sql, { slug, visibility: "public" }));
      // Somebody may have been deactivated since.
      const userIds = (JSON.parse(members) as string[]).filter((userId) =>
        isActiveMember(sql, userId),
      );
      for (const userId of userIds) {
        sql.exec(
          "INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)",
          conversationId,
          userId,
          now,
        );
        initializeConversationReadPosition(sql, conversationId, userId, nowMs);
      }
      changes.push({ conversationId, userIds });
    }
    if (waiting.length < CHANNELS_AT_ONCE) {
      setStatus(sql, input.importId, "published");
    }
  }
  return {
    status: "ok",
    import: requireImport(sql, input.importId),
    changes,
    tookSlugFrom,
  };
}

export type RemoveSlackImportResult =
  | { status: "ok"; done: boolean; changes: SlackChannelChange[] }
  | Refused
  | { status: "in_use"; slug: string }
  | { status: "other_unfinished" };

/** The tables that hold what somebody made in a Channel, and that is more than an import may take with it. */
const MADE_IN_CHANNEL = [
  "notes",
  "projects",
  "whiteboards",
  "webhooks",
  "scheduled_messages",
  "attachments",
];

/** An imported Channel in which somebody wrote or made something since. */
function findUsedChannel(sql: DomainSqlStorage, importId: string): string | null {
  const isUsed = [
    // Sequences are never reused, so there is a higher one only when somebody wrote there.
    "(SELECT last_sequence FROM conversations v WHERE v.id = i.conversation_id) > i.messages",
    ...MADE_IN_CHANNEL.map(
      (table) => `EXISTS (SELECT 1 FROM ${table} t WHERE t.conversation_id = i.conversation_id)`,
    ),
    // No edit that came from Slack is later than that. Only an edit can bring a Link preview here.
    `EXISTS (SELECT 1 FROM messages e JOIN slack_imports s ON s.id = i.import_id
              WHERE e.conversation_id = i.conversation_id AND e.edited_at > s.published_at)`,
  ].join(" OR ");
  return (
    sql
      .exec<{ slug: string }>(
        `SELECT c.slug FROM slack_import_channels i JOIN channels c ON c.conversation_id = i.conversation_id
          WHERE i.import_id = ? AND (${isUsed}) ORDER BY c.slug LIMIT 1`,
        importId,
      )
      .toArray()[0]?.slug ?? null
  );
}

/**
 * Removes an import, unless somebody has used one of its Channels. The first request hides them all, and
 * each one deletes a part. To be asked until it is `done`.
 */
export function removeSlackImport(
  sql: DomainSqlStorage,
  input: SlackImportRef,
): RemoveSlackImportResult {
  const access = admit(sql, input, ["importing", "publishing", "published", "removing"]);
  if (access.status === "wrong_step") {
    throw new Error("Every step allows removing.");
  }
  if (access.status !== "ok") {
    return access;
  }
  if (access.is !== "removing") {
    const slug = findUsedChannel(sql, input.importId);
    if (slug !== null) {
      return { status: "in_use", slug };
    }
    // Only one import can be unfinished, which includes one that is being removed.
    if (
      access.is === "published" &&
      sql.exec("SELECT 1 AS found FROM slack_imports WHERE status != 'published'").toArray()
        .length > 0
    ) {
      return { status: "other_unfinished" };
    }
    return {
      status: "ok",
      done: false,
      changes: hideChannels(sql, input.importId),
    };
  }
  return { status: "ok", done: deletePart(sql, input.importId), changes: [] };
}

function hideChannels(sql: DomainSqlStorage, importId: string): SlackChannelChange[] {
  setStatus(sql, importId, "removing");
  const channels = sql
    .exec<{
      id: string;
    }>("SELECT conversation_id AS id FROM slack_import_channels WHERE import_id = ?", importId)
    .toArray();
  return channels.map(({ id }) => {
    sql.exec("UPDATE channels SET visibility = 'private' WHERE conversation_id = ?", id);
    const members = sql
      .exec<{
        user_id: string;
      }>("DELETE FROM channel_members WHERE conversation_id = ? RETURNING user_id", id)
      .toArray();
    return {
      conversationId: id,
      userIds: members.map(({ user_id }) => user_id),
    };
  });
}

/** Replies come after their root, so they are deleted first. One Channel after another, because that takes no sorting. */
function newestMessages(sql: DomainSqlStorage, importId: string): Array<{ id: string }> {
  const channels = sql
    .exec<{ id: string }>(
      `SELECT i.conversation_id AS id FROM slack_import_channels i
        WHERE i.import_id = ? AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = i.conversation_id)
        LIMIT ?`,
      importId,
      CHANNELS_AT_ONCE,
    )
    .toArray();
  const messages: Array<{ id: string }> = [];
  for (const { id } of channels) {
    messages.push(
      ...sql
        .exec<{ id: string }>(
          "SELECT id FROM messages WHERE conversation_id = ? ORDER BY sequence DESC LIMIT ?",
          id,
          MESSAGES_AT_ONCE - messages.length,
        )
        .toArray(),
    );
  }
  return messages;
}

/** Deletes some of the Messages, then of the Channels, then of the people. Returns whether nothing is left. */
function deletePart(sql: DomainSqlStorage, importId: string): boolean {
  const messages = newestMessages(sql, importId);
  for (const { id } of messages) {
    sql.exec("DELETE FROM message_search_fts WHERE message_id = ?", id);
    sql.exec("DELETE FROM thread_participants WHERE root_message_id = ?", id);
    for (const table of [
      "search_unindexed_messages",
      "message_mentions",
      "message_reactions",
      "later_entries",
      "conversation_pins",
    ]) {
      sql.exec(`DELETE FROM ${table} WHERE message_id = ?`, id);
    }
    sql.exec("DELETE FROM messages WHERE id = ?", id);
  }
  if (messages.length > 0) {
    return false;
  }

  const channels = sql
    .exec<{
      id: string;
    }>(
      "SELECT conversation_id AS id FROM slack_import_channels WHERE import_id = ? LIMIT ?",
      importId,
      CHANNELS_AT_ONCE,
    )
    .toArray();
  for (const { id } of channels) {
    for (const table of [
      "conversation_read_positions",
      "conversation_notification_preferences",
      "favorite_conversations",
      "channel_previous_slugs",
      "channels",
    ]) {
      sql.exec(`DELETE FROM ${table} WHERE conversation_id = ?`, id);
    }
    sql.exec("DELETE FROM conversations WHERE id = ?", id);
    sql.exec("DELETE FROM slack_import_channels WHERE conversation_id = ?", id);
  }
  if (channels.length > 0) {
    return false;
  }

  const people = sql
    .exec<{
      slack_key: string;
      user_id: string;
    }>(
      "SELECT slack_key, user_id FROM slack_import_people WHERE import_id = ? LIMIT ?",
      importId,
      PEOPLE_AT_ONCE,
    )
    .toArray();
  for (const { slack_key: key, user_id: userId } of people) {
    sql.exec(
      "DELETE FROM slack_import_people WHERE import_id = ? AND slack_key = ?",
      importId,
      key,
    );
    if (isImportedPerson(userId)) {
      sql.exec("DELETE FROM users WHERE id = ?", userId);
    }
  }
  if (people.length > 0) {
    return false;
  }
  sql.exec("DELETE FROM slack_imports WHERE id = ?", importId);
  return true;
}
