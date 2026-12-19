import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { Message, ThreadSummary } from "../../src/shared/api";
import type { PinUpdatedPayload } from "../../src/shared/realtime";
import { checkSessionUsability } from "../../src/worker/domain/auth";
import { addChannelMember, createChannel, removeChannelMember, updateChannelTopic } from "../../src/worker/domain/channels";
import { checkConversationAccess } from "../../src/worker/domain/conversation-access";
import { sendDirectMessage } from "../../src/worker/domain/dms";
import { deleteMessage, editMessage, findMessageById, sendMessage } from "../../src/worker/domain/messages";
import { updateMember } from "../../src/worker/domain/members";
import { pinMessage, unpinMessage } from "../../src/worker/domain/pins";
import { addReaction, removeReaction } from "../../src/worker/domain/reactions";
import { readConversationReadState, readThreadReadState } from "../../src/worker/domain/read-state";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { sendReply } from "../../src/worker/domain/threads";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * `realtime/hub.ts` references Workers-only globals (`DurableObjectState`,
 * `WebSocketPair`), so the Node test tsconfig cannot follow a static import of
 * it. It runs fine under Vitest, so it is loaded dynamically and typed here.
 */
interface HubApi {
  closeSocketsForUser(state: FakeState, userId: string, options: { reason: "membership_deactivated" }): void;
  publishConversationUpdated(state: FakeState, conversationId: string, affectedUserIds?: readonly string[]): void;
  publishMessageCreated(state: FakeState, input: { message: Message; createdConversationUserIds?: readonly string[] }): void;
  publishMessageDeleted(
    state: FakeState,
    input: { message: Message; rootThread: ThreadSummary | null; removedMentionUserIds: readonly string[]; unpinnedPinCount?: number | null },
  ): void;
  publishMessageEdited(
    state: FakeState,
    input: { message: Message; rootThread: ThreadSummary | null; mentionChanges: { addedUserIds: readonly string[]; removedUserIds: readonly string[] } },
  ): void;
  publishPinUpdated(state: FakeState, payload: PinUpdatedPayload): void;
  publishReactionUpdated(state: FakeState, conversationId: string, messageId: string): void;
  publishReplyCreated(state: FakeState, input: { message: Message; rootThread: ThreadSummary }): void;
}

const HUB_MODULE = "../../src/worker/realtime/hub";
const hub = (await import(/* @vite-ignore */ HUB_MODULE)) as HubApi;
const {
  closeSocketsForUser,
  publishConversationUpdated,
  publishMessageCreated,
  publishMessageDeleted,
  publishMessageEdited,
  publishPinUpdated,
  publishReactionUpdated,
  publishReplyCreated,
} = hub;

/**
 * Security audit regression: the batched send fanout in `realtime/hub.ts` and
 * `realtime/delivery.ts` must never deliver a Conversation-scoped frame to a
 * socket whose User lacks current access, whose session is revoked, or whose
 * Membership is deactivated, including when access changes between publishes
 * and when the population spans several 50-User read batches.
 *
 * The hub publishers run unmodified against a fake `DurableObjectState`
 * backed by `node:sqlite`. Every delivered frame is checked against the
 * per-User reference rules (`checkConversationAccess`, `checkSessionUsability`,
 * and the per-User read-state and Message readers).
 */

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const BIG_LIMIT = { maxAttempts: 1_000_000, windowSeconds: 60 };
const USER_COUNT = 300;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class FakeSocket {
  readyState: number = WebSocket.OPEN;
  readonly frames: string[] = [];
  closeCode: number | null = null;
  constructor(readonly label: string) {}
  send(payload: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error("socket not open");
    }
    this.frames.push(payload);
  }
  close(code: number): void {
    this.readyState = WebSocket.CLOSED;
    this.closeCode = code;
  }
}

interface FakeState {
  storage: { sql: DomainSqlStorage; transactionSync<T>(work: () => T): T };
  getWebSockets(tag?: string): FakeSocket[];
  getTags(socket: FakeSocket): string[];
}

interface Harness {
  db: DatabaseSync;
  sql: DomainSqlStorage;
  state: FakeState;
  sockets: Map<FakeSocket, string[]>;
  transactions: () => number;
  /** After setup, any SQL outside transactionSync throws. */
  enforceTransactions: () => void;
  users: string[];
}

function createHarness(): Harness {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  let depth = 0;
  let transactionCount = 0;
  let allowOutside = true;
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      if (depth === 0 && !allowOutside) {
        throw new Error(`SQL ran outside transactionSync: ${query.slice(0, 60)}`);
      }
      const statement = db.prepare(query);
      const rows = (statement.columns().length > 0
        ? statement.all(...(bindings as SQLInputValue[]))
        : (statement.run(...(bindings as SQLInputValue[])), [])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
  const sockets = new Map<FakeSocket, string[]>();
  const state: FakeState = {
    storage: {
      sql,
      transactionSync<T>(work: () => T): T {
        depth += 1;
        transactionCount += 1;
        db.exec("SAVEPOINT tx");
        try {
          const result = work();
          db.exec("RELEASE tx");
          return result;
        } catch (error) {
          db.exec("ROLLBACK TO tx");
          db.exec("RELEASE tx");
          throw error;
        } finally {
          depth -= 1;
        }
      },
    },
    getWebSockets(tag?: string) {
      return [...sockets.entries()]
        .filter(([, tags]) => tag === undefined || tags.includes(tag))
        .map(([socket]) => socket);
    },
    getTags(socket: FakeSocket) {
      return sockets.get(socket) ?? [];
    },
  };

  const at = new Date(T0).toISOString();
  db.prepare(
    "INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_1', 'Audit', ?, ?)",
  ).run(at, at);
  const users = Array.from({ length: USER_COUNT }, (_, index) => `usr_${String(index).padStart(3, "0")}`);
  const expires = new Date(T0 + 30 * 86_400_000).toISOString();
  for (const [index, userId] of users.entries()) {
    db.prepare(
      "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'hash', ?, ?)",
    ).run(userId, `${userId}@example.test`, `h${userId.slice(4)}`, `User ${index}`, at, at);
    db.prepare(
      "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_1', ?, 'active', ?, ?)",
    ).run(userId, index === 0 ? "admin" : "member", at, at);
    db.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(`ses_${userId}`, userId, `hash_${userId}`, at, at, expires);
  }
  return {
    db,
    sql,
    state,
    sockets,
    transactions: () => transactionCount,
    enforceTransactions: () => {
      allowOutside = false;
    },
    users,
  };
}

function connect(harness: Harness, userId: string, sessionId = `ses_${userId}`): FakeSocket {
  const socket = new FakeSocket(`${userId}/${sessionId}`);
  harness.sockets.set(socket, [`user:${userId}`, `session:${sessionId}`]);
  return socket;
}

function tx<T>(harness: Harness, work: (sql: DomainSqlStorage) => T): T {
  return harness.state.storage.transactionSync(() => work(harness.sql));
}

type Frame = { type: string; payload: Record<string, unknown> };

/**
 * Checks every frame delivered since the last call against the per-User
 * reference rules and returns the frames grouped by socket.
 */
function drainAndCheck(harness: Harness): Map<FakeSocket, Frame[]> {
  const { sql } = harness;
  const now = Date.now();
  const delivered = new Map<FakeSocket, Frame[]>();
  for (const [socket, tags] of harness.sockets) {
    const frames = socket.frames.splice(0).map((raw) => JSON.parse(raw) as Frame);
    delivered.set(socket, frames);
    const userId = tags.find((tag) => tag.startsWith("user:"))?.slice(5) ?? "";
    const sessionId = tags.find((tag) => tag.startsWith("session:"))?.slice(8);
    const usable =
      sessionId !== undefined && checkSessionUsability(sql, sessionId, userId, now) === "active";
    for (const frame of frames) {
      if (frame.type === "session.revoked") {
        expect(usable, `${socket.label} revoked while usable`).toBe(false);
        continue;
      }
      expect(usable, `${socket.label} received ${frame.type} with an unusable session`).toBe(true);
      const conversationId = frame.payload.conversationId as string | undefined;
      if (conversationId === undefined) {
        continue;
      }
      if (frame.type === "conversation.updated" && frame.payload.removed === true) {
        expect(checkConversationAccess(sql, conversationId, userId).status).not.toBe("allowed");
        continue;
      }
      expect(
        checkConversationAccess(sql, conversationId, userId).status,
        `${socket.label} received ${frame.type} for ${conversationId} without access`,
      ).toBe("allowed");
      if (frame.type === "read-state.updated") {
        const conversationState = frame.payload.conversationReadState;
        if (conversationState !== null) {
          expect(conversationState).toEqual(readConversationReadState(sql, conversationId, userId));
        }
        const threadState = frame.payload.threadReadState as { rootMessageId: string } | null;
        if (threadState !== null) {
          expect(threadState).toEqual(
            readThreadReadState(sql, conversationId, threadState.rootMessageId, userId),
          );
        }
      }
      if (frame.type === "message.created" || frame.type === "reaction.updated" || frame.type === "message.updated") {
        const message = frame.payload.message as Message;
        expect(message).toEqual(findMessageById(sql, message.id, userId));
      }
    }
  }
  return delivered;
}

function receivedTypes(frames: Frame[], type: string, messageId?: string): number {
  return frames.filter(
    (frame) =>
      frame.type === type &&
      (messageId === undefined || (frame.payload.message as Message | undefined)?.id === messageId),
  ).length;
}

describe("security audit: realtime fanout authorization", () => {
  it("never delivers a frame to a User without current access across a randomized 300-User run", () => {
    const harness = createHarness();
    const { users } = harness;
    const random = mulberry32(20261219);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    let idCounter = 0;
    const nextId = (prefix: string) => `${prefix}_${String((idCounter += 1)).padStart(6, "0")}`;
    let clock = T0 + 1_000;
    const tick = () => (clock += 1_000);

    // #general holds everyone; the private Channel and public Channel take
    // scattered members so every 50-User read batch mixes allowed and denied Users.
    const general = "cnv_general";
    tx(harness, (sql) => {
      const at = new Date(tick()).toISOString();
      sql.exec("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)", general, at);
      sql.exec(
        "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, 'general', 'public', 1, ?)",
        general,
        at,
      );
      for (const userId of users) {
        sql.exec("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)", general, userId, at);
      }
    });
    const privateChannel = "cnv_private";
    const publicChannel = "cnv_public";
    tx(harness, (sql) => {
      createChannel(sql, { actingUserId: users[7]!, channelId: privateChannel, slug: "secret", visibility: "private", ...BIG_LIMIT }, tick());
      createChannel(sql, { actingUserId: users[9]!, channelId: publicChannel, slug: "open", visibility: "public", ...BIG_LIMIT }, tick());
      for (const userId of users) {
        if (userId !== users[7] && random() < 0.4) {
          addChannelMember(sql, { actingUserId: users[7]!, channelId: privateChannel, targetUserId: userId }, tick());
        }
        if (userId !== users[9] && random() < 0.5) {
          addChannelMember(sql, { actingUserId: users[9]!, channelId: publicChannel, targetUserId: userId }, tick());
        }
      }
    });

    // Every User connects one socket; some connect two. One socket carries a
    // revoked session and one carries malformed tags.
    for (const userId of users) {
      connect(harness, userId);
      if (random() < 0.1) {
        connect(harness, userId);
      }
    }
    const malformed = new FakeSocket("malformed");
    harness.sockets.set(malformed, ["user:usr_001"]);
    tx(harness, (sql) => {
      sql.exec(
        "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES ('ses_revoked', ?, 'hash_revoked', ?, ?, ?, ?)",
        users[3]!,
        new Date(T0).toISOString(),
        new Date(T0).toISOString(),
        new Date(T0 + 86_400_000 * 30).toISOString(),
        new Date(T0).toISOString(),
      );
    });
    const revokedSocket = connect(harness, users[3]!, "ses_revoked");

    harness.enforceTransactions();
    const conversations = [general, privateChannel, publicChannel];
    const liveRoots = new Map<string, string[]>(conversations.map((id) => [id, []]));
    const liveMessages: Array<{ id: string; conversationId: string; authorId: string }> = [];
    const dms: string[] = [];
    let checkedFrames = 0;
    let deniedChecks = 0;

    const memberOf = (conversationId: string): string[] =>
      users.filter((userId) => checkConversationAccess(harness.sql, conversationId, userId).status === "allowed");

    const mentionBody = (conversationId: string) => {
      // Mention two random Users: one may lack access and must not resolve.
      return `hello @h${pick(users).slice(4)} and @h${pick(users).slice(4)} in ${conversationId}`;
    };

    for (let step = 0; step < 220; step += 1) {
      const roll = random();
      const conversationId = pick(conversations);
      const members = tx(harness, () => memberOf(conversationId));
      if (members.length === 0) {
        continue;
      }
      let expectedRecipientsFor: { messageId: string; conversationId: string } | null = null;
      if (roll < 0.25) {
        const author = pick(members);
        const result = tx(harness, (sql) =>
          sendMessage(sql, {
            actingUserId: author,
            conversationId,
            messageId: nextId("msg"),
            body: mentionBody(conversationId),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishMessageCreated(harness.state, { message: result.message });
          liveRoots.get(conversationId)!.push(result.message.id);
          liveMessages.push({ id: result.message.id, conversationId, authorId: author });
          expectedRecipientsFor = { messageId: result.message.id, conversationId };
        }
      } else if (roll < 0.4 && liveRoots.get(conversationId)!.length > 0) {
        const author = pick(members);
        const result = tx(harness, (sql) =>
          sendReply(sql, {
            actingUserId: author,
            conversationId,
            rootMessageId: pick(liveRoots.get(conversationId)!),
            messageId: nextId("msg"),
            body: mentionBody(conversationId),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishReplyCreated(harness.state, { message: result.message, rootThread: result.thread });
          liveMessages.push({ id: result.message.id, conversationId, authorId: author });
          expectedRecipientsFor = { messageId: result.message.id, conversationId };
        }
      } else if (roll < 0.5 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const result = tx(harness, (sql) =>
          editMessage(sql, { actingUserId: target.authorId, messageId: target.id, body: mentionBody(target.conversationId) }, BIG_LIMIT, tick()),
        );
        if (result.status === "edited") {
          publishMessageEdited(harness.state, {
            message: result.message,
            rootThread: result.rootThread,
            mentionChanges: result.mentionChanges,
          });
        }
      } else if (roll < 0.56 && liveMessages.length > 0) {
        const index = Math.floor(random() * liveMessages.length);
        const target = liveMessages[index]!;
        const actor = random() < 0.3 ? users[0]! : target.authorId;
        const result = tx(harness, (sql) => deleteMessage(sql, { actingUserId: actor, messageId: target.id }, tick()));
        if (result.status === "deleted") {
          publishMessageDeleted(harness.state, {
            message: result.message,
            rootThread: result.rootThread,
            removedMentionUserIds: result.removedMentionUserIds,
            unpinnedPinCount: result.unpinnedPinCount,
          });
          liveMessages.splice(index, 1);
          const roots = liveRoots.get(target.conversationId)!;
          if (roots.includes(target.id)) {
            roots.splice(roots.indexOf(target.id), 1);
          }
        }
      } else if (roll < 0.66 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const actor = pick(users);
        const add = random() < 0.7;
        const result = tx(harness, (sql) =>
          add
            ? addReaction(sql, { actingUserId: actor, messageId: target.id, emoji: pick(["👍", "🎉"]) }, BIG_LIMIT, tick())
            : removeReaction(sql, { actingUserId: actor, messageId: target.id, emoji: "👍" }, BIG_LIMIT, tick()),
        );
        if (result.status === "ok" && result.changed) {
          publishReactionUpdated(harness.state, result.message.conversationId, result.message.id);
        } else if (result.status !== "ok") {
          deniedChecks += 1;
        }
      } else if (roll < 0.72 && liveMessages.length > 0) {
        const target = pick(liveMessages);
        const actor = pick(users);
        const pin = random() < 0.7;
        const result = tx(harness, (sql) =>
          pin
            ? pinMessage(sql, { actingUserId: actor, conversationId: target.conversationId, messageId: target.id }, BIG_LIMIT, tick())
            : unpinMessage(sql, { actingUserId: actor, conversationId: target.conversationId, messageId: target.id }, BIG_LIMIT, tick()),
        );
        if (result.status === "pinned") {
          publishPinUpdated(harness.state, { conversationId: target.conversationId, action: "pinned", messageId: target.id, pinCount: result.pinCount });
        } else if (result.status === "ok" && result.removed) {
          publishPinUpdated(harness.state, { conversationId: target.conversationId, action: "unpinned", messageId: target.id, pinCount: result.pinCount });
        } else if (result.status === "forbidden" || result.status === "not_found" || result.status === "member_required") {
          deniedChecks += 1;
        }
      } else if (roll < 0.8 && conversationId !== general) {
        // Membership churn between publishes: remove or add someone.
        const actor = pick(members);
        const target = pick(users);
        if (random() < 0.5) {
          const result = tx(harness, (sql) => removeChannelMember(sql, { actingUserId: actor, channelId: conversationId, targetUserId: target }));
          if (result.status === "removed" && result.removed) {
            publishConversationUpdated(harness.state, conversationId, [target]);
          }
        } else {
          const result = tx(harness, (sql) => addChannelMember(sql, { actingUserId: actor, channelId: conversationId, targetUserId: target }, tick()));
          if (result.status === "added" && result.changed) {
            publishConversationUpdated(harness.state, conversationId, [target]);
          }
        }
      } else if (roll < 0.84) {
        const result = tx(harness, (sql) =>
          updateChannelTopic(sql, { actingUserId: pick(members), channelId: conversationId, topic: `topic ${step}` }, BIG_LIMIT, tick()),
        );
        if (result.status === "updated" && result.changed) {
          publishConversationUpdated(harness.state, conversationId);
        }
      } else if (roll < 0.88) {
        // Deactivate a User without closing their sockets first, so only the
        // fanout re-check stands between them and the next frame.
        const target = pick(users.slice(1));
        tx(harness, (sql) =>
          updateMember(sql, { actingUserId: users[0]!, targetUserId: target, role: null, status: "deactivated", ...BIG_LIMIT }, tick()),
        );
        if (random() < 0.5) {
          closeSocketsForUser(harness.state, target, { reason: "membership_deactivated" });
        }
      } else if (roll < 0.9) {
        const target = pick(users.slice(1));
        tx(harness, (sql) =>
          updateMember(sql, { actingUserId: users[0]!, targetUserId: target, role: null, status: "active", ...BIG_LIMIT }, tick()),
        );
      } else if (roll < 0.95) {
        const sender = pick(users);
        const recipient = pick(users);
        const result = tx(harness, (sql) =>
          sendDirectMessage(sql, {
            actingUserId: sender,
            recipientUserId: recipient,
            conversationId: nextId("cnv"),
            messageId: nextId("msg"),
            body: mentionBody("dm"),
            attachmentIds: [],
            clientMessageId: nextId("cm"),
          }, BIG_LIMIT, tick()),
        );
        if (result.status === "created") {
          publishMessageCreated(harness.state, {
            message: result.message,
            createdConversationUserIds: result.createdConversation ? [sender, recipient] : undefined,
          });
          if (!dms.includes(result.message.conversationId)) {
            dms.push(result.message.conversationId);
            conversations.push(result.message.conversationId);
            liveRoots.set(result.message.conversationId, []);
          }
          liveRoots.get(result.message.conversationId)!.push(result.message.id);
          liveMessages.push({ id: result.message.id, conversationId: result.message.conversationId, authorId: sender });
          expectedRecipientsFor = { messageId: result.message.id, conversationId: result.message.conversationId };
        }
      } else {
        // A socket whose session gets revoked mid-run.
        const target = pick(users);
        tx(harness, (sql) => sql.exec("UPDATE sessions SET revoked_at = ? WHERE id = ?", new Date(tick()).toISOString(), `ses_${target}`));
      }
      const delivered = tx(harness, () => drainAndCheck(harness));
      for (const frames of delivered.values()) {
        checkedFrames += frames.length;
      }
      if (expectedRecipientsFor !== null) {
        const { messageId, conversationId: targetConversation } = expectedRecipientsFor;
        // Completeness: every open socket of a User with access gets the frame once.
        tx(harness, (sql) => {
          for (const [socket, frames] of delivered) {
            if (socket.readyState !== WebSocket.OPEN) {
              continue;
            }
            const tags = harness.sockets.get(socket)!;
            const userTag = tags.find((tag) => tag.startsWith("user:"));
            const sessionTag = tags.find((tag) => tag.startsWith("session:"));
            if (userTag === undefined || sessionTag === undefined) {
              continue;
            }
            const userId = userTag.slice(5);
            const allowed =
              checkSessionUsability(sql, sessionTag.slice(8), userId, Date.now()) === "active" &&
              checkConversationAccess(sql, targetConversation, userId).status === "allowed";
            expect(receivedTypes(frames, "message.created", messageId), socket.label).toBe(allowed ? 1 : 0);
          }
        });
      }
    }

    expect(malformed.closeCode).not.toBeNull();
    expect(revokedSocket.closeCode).not.toBeNull();
    expect(checkedFrames).toBeGreaterThan(5_000);
    expect(deniedChecks).toBeGreaterThan(0);
    console.log(`[security-fanout-audit] checked ${checkedFrames} frames, ${deniedChecks} denied mutations`);
  });

  it("stops delivering to a removed member and to a deactivated member whose socket was never closed", () => {
    const harness = createHarness();
    const [owner, insider, outsider] = harness.users as [string, string, string];
    tx(harness, (sql) => {
      createChannel(sql, { actingUserId: owner, channelId: "cnv_p", slug: "p", visibility: "private", ...BIG_LIMIT }, T0 + 1);
      addChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }, T0 + 2);
    });
    const insiderSocket = connect(harness, insider);
    const outsiderSocket = connect(harness, outsider);
    harness.enforceTransactions();

    const send = (body: string) => {
      const result = tx(harness, (sql) =>
        sendMessage(sql, { actingUserId: owner, conversationId: "cnv_p", messageId: `msg_${body}`, body, attachmentIds: [], clientMessageId: `cm_${body}` }, BIG_LIMIT, Date.now()),
      );
      if (result.status !== "created") throw new Error(result.status);
      // The whole plan (session, access, and read-state batches) runs in one
      // synchronous transactionSync, and the strict adapter throws on any SQL
      // outside it, so no other request can change access between batches.
      const before = harness.transactions();
      const returned: unknown = publishMessageCreated(harness.state, { message: result.message });
      expect(returned).toBeUndefined();
      expect(harness.transactions() - before).toBe(1);
    };

    send("one");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_one"))).toBe(true);
    expect(outsiderSocket.frames.some((raw) => raw.includes("msg_one"))).toBe(false);

    tx(harness, (sql) => removeChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }));
    publishConversationUpdated(harness.state, "cnv_p", [insider]);
    insiderSocket.frames.length = 0;
    send("two");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_two"))).toBe(false);

    tx(harness, (sql) => addChannelMember(sql, { actingUserId: owner, channelId: "cnv_p", targetUserId: insider }, Date.now()));
    tx(harness, (sql) =>
      updateMember(sql, { actingUserId: owner, targetUserId: insider, role: null, status: "deactivated", ...BIG_LIMIT }, Date.now()),
    );
    // No closeSocketsForUser here: the fanout re-check alone must revoke.
    insiderSocket.frames.length = 0;
    send("three");
    expect(insiderSocket.frames.some((raw) => raw.includes("msg_three"))).toBe(false);
    expect(insiderSocket.frames.map((raw) => JSON.parse(raw).type)).toEqual(["session.revoked"]);
    expect(insiderSocket.closeCode).not.toBeNull();
  });
});
