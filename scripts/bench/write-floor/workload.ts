/**
 * The write-floor workload, shared by the node:sqlite host and the workerd
 * host. Each operation runs one write path the way the Workspace DO runs it:
 * the domain transaction, then the synchronous Realtime Hub publish to every
 * connected Member through fake hibernatable sockets. Every operation counts
 * its SQL statements, sums rows read when the host reports them (workerd), and
 * hashes its result and delivered frames so before and after can be compared.
 *
 * Only APIs present on both sides of a before/after comparison are used.
 */
import { markConversationRead, markThreadRead } from "../../../src/worker/domain/read-state";
import { deleteMessage, editMessage, sendMessage } from "../../../src/worker/domain/messages";
import { addReaction, removeReaction } from "../../../src/worker/domain/reactions";
import type { DomainSqlStorage, DomainSqlValue } from "../../../src/worker/domain/sql-storage";
import { sendReply } from "../../../src/worker/domain/threads";

export const GENERAL_ID = "cnv_general";
export const MEMBERS = 60;
export const TARGETS_PER_OPERATION = 16;
const NO_LIMIT = { maxAttempts: 1_000_000, windowSeconds: 60 } as const;
const T_OPS = Date.UTC(2026, 6, 1, 0, 0, 0);
const BENCH_EMOJI = "🔥";

export interface Manifest {
  size: number;
  schemaVersion: number;
  users: string[];
  handles: string[];
  replyRoots: string[];
  reactRoots: string[];
  editRoots: Array<{ id: string; authorId: string }>;
  deleteRoots: Array<{ id: string; authorId: string }>;
  deleteReplies: Array<{ id: string; authorId: string }>;
  unmentionMessages: Array<{ id: string; authorId: string }>;
  readThread: Array<{ rootId: string; userId: string }>;
  readConversationUsers: string[];
}

export const OPERATIONS = [
  "send",
  "reply",
  "reaction.add",
  "reaction.remove",
  "edit",
  "edit.unmention",
  "delete.reply",
  "delete.root",
  "read.conversation",
  "read.thread",
] as const;
export type OperationName = (typeof OPERATIONS)[number];

/**
 * The Realtime Hub publish functions (`src/worker/realtime/hub.ts`), passed in
 * so this module stays free of Worker-only types and the node typecheck can
 * include it.
 */
export type Publishers = Record<
  | "publishMessageCreated"
  | "publishMessageDeleted"
  | "publishMessageEdited"
  | "publishMessageRefreshed"
  | "publishReadStateUpdated"
  | "publishReplyCreated",
  (...args: any[]) => void
>;

export interface RawSql {
  /** Runs one statement and returns its rows plus rows read (null when the host cannot count). */
  exec(query: string, bindings: unknown[]): { rows: Record<string, DomainSqlValue>[]; rowsRead: number | null };
}

export interface OperationResult {
  statements: number;
  rowsRead: number | null;
  frames: number;
  digest: string;
}

export interface QueryProfileEntry {
  operation: string;
  query: string;
  calls: number;
  rowsRead: number;
}

/** 64-bit digest from two 32-bit string hashes (no node:crypto in workerd). */
function digestOf(text: string): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    fnv = Math.imul(fnv ^ code, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) + code) >>> 0;
  }
  return `${fnv.toString(16).padStart(8, "0")}${djb.toString(16).padStart(8, "0")}`;
}

export function createWorkload(
  raw: RawSql,
  transactionSync: <T>(work: () => T) => T,
  manifest: Manifest,
  hub: Publishers,
) {
  let statements = 0;
  let rowsRead: number | null = 0;
  let activeOperation = "setup";
  const profile = new Map<string, QueryProfileEntry>();
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      statements += 1;
      const result = raw.exec(query, bindings);
      const key = `${activeOperation}\u0000${query}`;
      const entry = profile.get(key) ?? { operation: activeOperation, query: query.replace(/\s+/g, " ").trim(), calls: 0, rowsRead: 0 };
      entry.calls += 1;
      if (result.rowsRead === null) {
        rowsRead = null;
      } else {
        entry.rowsRead += result.rowsRead;
        if (rowsRead !== null) {
          rowsRead += result.rowsRead;
        }
      }
      profile.set(key, entry);
      const rows = result.rows as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) {
            throw new Error(`Expected 1 row, got ${rows.length}`);
          }
          return rows[0]!;
        },
      };
    },
  };

  let frames: string[] = [];
  const tags = new Map<object, string[]>();
  const sockets = manifest.users.map((userId, index) => {
    const socket = {
      readyState: 1,
      send(payload: string) {
        frames.push(`${index}\t${payload}`);
      },
      close() {},
    };
    tags.set(socket, [`user:${userId}`, `session:ses_${String(index).padStart(2, "0")}`]);
    return socket;
  });
  const state = {
    getWebSockets(tag?: string) {
      return tag === undefined ? sockets : sockets.filter((socket) => tags.get(socket)!.includes(tag));
    },
    getTags(socket: object) {
      return tags.get(socket)!;
    },
    storage: { sql, transactionSync },
  };

  const tx = <T>(work: () => T): T => transactionSync(work);
  const expect = (result: { status: string }, status: string, operation: string) => {
    if (result.status !== status) {
      throw new Error(`${operation} returned ${result.status}, expected ${status}`);
    }
  };

  function perform(operation: OperationName, index: number, nowMs: number): unknown {
    const users = manifest.users;
    const handle = (offset: number) => manifest.handles[(index * 7 + offset) % users.length]!;
    switch (operation) {
      case "send": {
        const author = users[(index * 37) % users.length]!;
        const id = `msg_bench_send_${index}`;
        const body = index % 4 === 0 ? `bench send ${index} @${handle(5)}` : `bench send ${index}`;
        const result = tx(() =>
          sendMessage(sql, { actingUserId: author, conversationId: GENERAL_ID, messageId: id, body, attachmentIds: [], clientMessageId: `cm_${id}` }, NO_LIMIT, nowMs),
        );
        expect(result, "created", operation);
        if (result.status === "created") {
          hub.publishMessageCreated(state, { message: result.message });
        }
        return result;
      }
      case "reply": {
        const author = users[(index * 53 + 7) % users.length]!;
        const id = `msg_bench_reply_${index}`;
        const result = tx(() =>
          sendReply(
            sql,
            { actingUserId: author, conversationId: GENERAL_ID, rootMessageId: manifest.replyRoots[index]!, messageId: id, body: index % 2 === 0 ? `bench reply @${handle(1)}` : "bench reply", attachmentIds: [], clientMessageId: `cm_${id}` },
            NO_LIMIT,
            nowMs,
          ),
        );
        expect(result, "created", operation);
        if (result.status === "created") {
          hub.publishReplyCreated(state, { message: result.message, rootThread: result.thread });
        }
        return result;
      }
      case "reaction.add":
      case "reaction.remove": {
        const input = { actingUserId: users[(index * 5 + 1) % users.length]!, messageId: manifest.reactRoots[index]!, emoji: BENCH_EMOJI };
        const result = tx(() => (operation === "reaction.add" ? addReaction : removeReaction)(sql, input, NO_LIMIT, nowMs));
        expect(result, "ok", operation);
        if (result.status === "ok" && result.changed) {
          hub.publishMessageRefreshed(state, "reaction.updated", result.message.conversationId, result.message.id);
        } else {
          throw new Error(`${operation} did not change a Reaction`);
        }
        return result;
      }
      case "edit":
      case "edit.unmention": {
        const target = operation === "edit" ? manifest.editRoots[index]! : manifest.unmentionMessages[index]!;
        const result = tx(() => editMessage(sql, { actingUserId: target.authorId, messageId: target.id, body: `bench edit ${index}` }, NO_LIMIT, nowMs));
        expect(result, "edited", operation);
        if (result.status === "edited") {
          if (operation === "edit.unmention" && result.mentionChanges.removedUserIds.length === 0) {
            throw new Error("edit.unmention removed no Mention");
          }
          hub.publishMessageEdited(state, { message: result.message, rootThread: result.rootThread, mentionChanges: result.mentionChanges });
        }
        return result;
      }
      case "delete.reply":
      case "delete.root": {
        const target = operation === "delete.reply" ? manifest.deleteReplies[index]! : manifest.deleteRoots[index]!;
        const result = tx(() => deleteMessage(sql, { actingUserId: target.authorId, messageId: target.id }, nowMs));
        expect(result, "deleted", operation);
        if (result.status === "deleted") {
          hub.publishMessageDeleted(state, {
            message: result.message,
            rootThread: result.rootThread,
            removedMentionUserIds: result.removedMentionUserIds,
            unpinnedPinCount: result.unpinnedPinCount,
          });
        }
        return result;
      }
      case "read.conversation": {
        const userId = manifest.readConversationUsers[index]!;
        const result = tx(() => markConversationRead(sql, { actingUserId: userId, conversationId: GENERAL_ID, requestedSequence: null }, nowMs));
        expect(result, "ok", operation);
        if (result.status === "ok") {
          hub.publishReadStateUpdated(state, userId, { conversationReadState: result.readState, threadReadState: null });
        }
        return result;
      }
      case "read.thread": {
        const target = manifest.readThread[index]!;
        const result = tx(() =>
          markThreadRead(sql, { actingUserId: target.userId, conversationId: GENERAL_ID, rootMessageId: target.rootId, requestedSequence: null }, nowMs),
        );
        expect(result, "ok", operation);
        if (result.status === "ok") {
          if (!result.changed) {
            throw new Error("read.thread did not advance");
          }
          hub.publishReadStateUpdated(state, target.userId, { conversationReadState: result.conversationReadState, threadReadState: result.threadState });
        }
        return result;
      }
    }
  }

  return {
    sql,
    run(operation: OperationName, index: number): OperationResult {
      const statementsBefore = statements;
      const rowsBefore = rowsRead;
      activeOperation = operation;
      frames = [];
      const nowMs = T_OPS + (index * OPERATIONS.length + OPERATIONS.indexOf(operation)) * 1_000;
      const result = perform(operation, index, nowMs);
      activeOperation = "idle";
      return {
        statements: statements - statementsBefore,
        rowsRead: rowsRead === null || rowsBefore === null ? null : rowsRead - rowsBefore,
        frames: frames.length,
        digest: digestOf(`${operation}#${index}\n${JSON.stringify(result)}\n${frames.join("\n")}`),
      };
    },
    profile(): QueryProfileEntry[] {
      return [...profile.values()];
    },
  };
}
