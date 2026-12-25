import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { expect } from "vitest";

import type { AdminResetNotice, AlertSettings, ConversationFavoriteResponse, MemberDirectoryEntry, Message, NotificationPreferenceLevel, ScheduledMessageCounts, ThreadSummary } from "../../src/shared/api";
import type {
  CustomEmojiEvent,
  NoteUpdatedEvent,
  LaterUpdatedPayload,
  PinUpdatedPayload,
  ProjectUpdatedEvent,
  TaskUpdatedEvent,
  WhiteboardUpdatedEvent,
} from "../../src/shared/realtime";
import { checkSessionUsability } from "../../src/worker/domain/auth";
import { checkConversationAccess } from "../../src/worker/domain/conversation-access";
import { findMessageById } from "../../src/worker/domain/messages";
import { readConversationReadState, readThreadReadState } from "../../src/worker/domain/read-state";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";

/**
 * Shared harness for the realtime fanout security audits: the unmodified hub
 * publishers run against a fake `DurableObjectState` backed by `node:sqlite`,
 * and every delivered frame is checked against the per-User reference rules
 * (`checkConversationAccess`, `checkSessionUsability`, and the per-User
 * read-state and Message readers).
 */

/**
 * `realtime/hub.ts` references Workers-only globals (`DurableObjectState`,
 * `WebSocketPair`), so the Node test tsconfig cannot follow a static import of
 * it. It runs fine under Vitest, so it is loaded dynamically and typed here.
 */
export interface HubApi {
  MAX_USERS_FOR_TAG_LOOKUP_ONLY: number;
  FULL_LISTING_AUDIENCE_SHARE: number;
  closeSocketsForSession(state: FakeState, sessionId: string): void;
  closeUnauthorizedSockets(state: FakeState): void;
  closeSocketsForUser(state: FakeState, userId: string, options: { reason: "membership_deactivated" }): void;
  handleSocketDisconnected(state: FakeState, socket: FakeSocket): void;
  readOnlineUserIds(state: FakeState, sql: DomainSqlStorage, nowMs: number): ReadonlySet<string>;
  publishChannelMembersUpdated(state: FakeState, channelId: string): void;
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
  publishFavoriteUpdated(state: FakeState, userId: string, favorite: ConversationFavoriteResponse): void;
  publishNotificationPreferenceUpdated(state: FakeState, userId: string, conversationId: string, level: NotificationPreferenceLevel): void;
  publishAdminResetUpdated(state: FakeState, userId: string, reset: AdminResetNotice | null): void;
  publishTwoFactorUpdated(state: FakeState, userId: string): void;
  publishAlertSettingsUpdated(
    state: FakeState,
    userId: string,
    alertSettings: AlertSettings,
  ): void;
  publishCustomEmojiEvent(state: FakeState, event: CustomEmojiEvent): void;
  publishScheduledMessagesUpdated(state: FakeState, userId: string, counts: ScheduledMessageCounts): void;
  publishLaterUpdated(state: FakeState, userId: string, change: LaterUpdatedPayload): void;
  publishPinUpdated(state: FakeState, payload: PinUpdatedPayload): void;
  publishChannelContentEvent(state: FakeState, event: ProjectUpdatedEvent | TaskUpdatedEvent | WhiteboardUpdatedEvent | NoteUpdatedEvent): void;
  publishMessageRefreshed(state: FakeState, type: "reaction.updated" | "link-preview.updated", conversationId: string, messageId: string): void;
  publishReadStateUpdated(
    state: FakeState,
    userId: string,
    readState: { conversationReadState: unknown; threadReadState: unknown },
  ): void;
  publishReplyCreated(state: FakeState, input: { message: Message; rootThread: ThreadSummary }): void;
  publishUserUpdated(state: FakeState, user: MemberDirectoryEntry): void;
}

const HUB_MODULE = "../../src/worker/realtime/hub";
export const hub = (await import(/* @vite-ignore */ HUB_MODULE)) as HubApi;

export const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
export const BIG_LIMIT = { maxAttempts: 1_000_000, windowSeconds: 60 };

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FakeSocket {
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

export interface FakeState {
  storage: { sql: DomainSqlStorage; transactionSync<T>(work: () => T): T };
  getWebSockets(tag?: string): FakeSocket[];
  getTags(socket: FakeSocket): string[];
}

export interface Harness {
  db: DatabaseSync;
  sql: DomainSqlStorage;
  state: FakeState;
  sockets: Map<FakeSocket, string[]>;
  transactions: () => number;
  /** After setup, any SQL outside transactionSync throws. */
  enforceTransactions: () => void;
  /** `users[0]` is the Workspace Admin; everyone else is a Member. */
  users: string[];
}

export function createHarness(userCount: number): Harness {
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
  // The publishers run the same few queries for every User. Compiling one costs far more than running it.
  const statements = new Map<string, StatementSync>();
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      if (depth === 0 && !allowOutside) {
        throw new Error(`SQL ran outside transactionSync: ${query.slice(0, 60)}`);
      }
      let statement = statements.get(query);
      if (statement === undefined) {
        statement = db.prepare(query);
        statements.set(query, statement);
      }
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
  const users = Array.from({ length: userCount }, (_, index) => `usr_${String(index).padStart(3, "0")}`);
  const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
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

export function connect(harness: Harness, userId: string, sessionId = `ses_${userId}`): FakeSocket {
  const socket = new FakeSocket(`${userId}/${sessionId}#${harness.sockets.size}`);
  harness.sockets.set(socket, [`user:${userId}`, `session:${sessionId}`]);
  return socket;
}

export function tx<T>(harness: Harness, work: (sql: DomainSqlStorage) => T): T {
  return harness.state.storage.transactionSync(() => work(harness.sql));
}

/** Creates `#general` with every harness User as a member. */
export function createGeneral(harness: Harness, conversationId = "cnv_general"): string {
  tx(harness, (sql) => {
    const at = new Date(T0).toISOString();
    sql.exec("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)", conversationId, at);
    sql.exec(
      "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, 'general', 'public', 1, ?)",
      conversationId,
      at,
    );
    for (const userId of harness.users) {
      sql.exec("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)", conversationId, userId, at);
    }
  });
  return conversationId;
}

export type Frame = { type: string; payload: Record<string, unknown> };

export function socketIdentity(harness: Harness, socket: FakeSocket): { userId: string; sessionId: string | undefined } {
  const tags = harness.sockets.get(socket) ?? [];
  return {
    userId: tags.find((tag) => tag.startsWith("user:"))?.slice(5) ?? "",
    sessionId: tags.find((tag) => tag.startsWith("session:"))?.slice(8),
  };
}

/** Whether the socket's session is usable now: not revoked, not expired, Member active. */
export function socketUsable(harness: Harness, socket: FakeSocket, nowMs = Date.now()): boolean {
  const { userId, sessionId } = socketIdentity(harness, socket);
  return sessionId !== undefined && checkSessionUsability(harness.sql, sessionId, userId, nowMs) === "active";
}

/**
 * Checks every frame delivered since the last call against the per-User
 * reference rules and returns the frames grouped by socket. Run inside `tx`.
 */
export function drainAndCheck(harness: Harness): Map<FakeSocket, Frame[]> {
  const { sql } = harness;
  const delivered = new Map<FakeSocket, Frame[]>();
  for (const socket of harness.sockets.keys()) {
    const frames = socket.frames.splice(0).map((raw) => JSON.parse(raw) as Frame);
    delivered.set(socket, frames);
    const { userId } = socketIdentity(harness, socket);
    const usable = socketUsable(harness, socket);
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
