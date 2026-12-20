import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { checkSessionUsabilities, checkSessionUsability } from "../../src/worker/domain/auth";
import {
  checkConversationAccess,
  readConversationMembers,
} from "../../src/worker/domain/conversation-access";
import { findMessageById, readMessageViews } from "../../src/worker/domain/messages";
import {
  readConversationReadStates,
  readThreadReadStates,
} from "../../src/worker/domain/read-state";
import type { DomainSqlStorage, DomainSqlValue } from "../../src/worker/domain/sql-storage";
import { MIGRATIONS } from "../../src/worker/migrations";
import { UNREAD_COUNT_CAP } from "../../src/shared/read-state";

/**
 * The batched reads realtime fanout uses must return, for every User, exactly
 * what the per-User definitions return. The reference queries below are the
 * per-User unread definitions as they stood before batching.
 */

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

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

interface Fixture {
  db: DatabaseSync;
  sql: DomainSqlStorage;
  users: string[];
  conversations: string[];
  roots: Array<{ id: string; conversationId: string }>;
  messageIds: string[];
}

function createFixture(): Fixture {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const random = mulberry32(7);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const users = Array.from({ length: 12 }, (_, index) => `usr_${String(index).padStart(2, "0")}`);
  const at = iso(T0);

  db.prepare(
    "INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_1', 'Fanout', ?, ?)",
  ).run(at, at);
  for (const [index, userId] of users.entries()) {
    db.prepare(
      "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'hash', ?, ?)",
    ).run(userId, `${userId}@example.test`, `h${userId.slice(4)}`, `User ${index}`, at, at);
    db.prepare(
      "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_1', ?, 'active', ?, ?)",
    ).run(userId, index === 0 ? "admin" : "member", at, at);
  }

  const members = new Map<string, string[]>();
  const addChannel = (id: string, slug: string, visibility: string, channelMembers: string[]) => {
    db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)").run(id, at);
    db.prepare(
      "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, slug, visibility, slug === "general" ? 1 : 0, at);
    for (const member of channelMembers) {
      db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)").run(id, member, at);
    }
    members.set(id, channelMembers);
  };
  addChannel("cnv_general", "general", "public", users);
  addChannel("cnv_public", "public", "public", users.slice(0, 7));
  addChannel("cnv_private", "private", "private", users.slice(4, 10));
  const addDm = (id: string, low: string, high: string) => {
    db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'dm', 0, ?)").run(id, at);
    db.prepare(
      "INSERT INTO dm_conversations (conversation_id, user_low_id, user_high_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, low, high, at);
    members.set(id, [low, high]);
  };
  addDm("cnv_dm_active", users[1]!, users[2]!);
  addDm("cnv_dm_deactivated", users[3]!, users[11]!);

  const conversations = [...members.keys()];
  const roots: Fixture["roots"] = [];
  const messageIds: string[] = [];
  let counter = 0;
  for (const conversationId of conversations) {
    const conversationMembers = members.get(conversationId)!;
    const conversationRoots: string[] = [];
    let sequence = 0;
    for (let count = 0; count < 70; count += 1) {
      counter += 1;
      sequence += 1;
      const id = `msg_${String(counter).padStart(4, "0")}`;
      const author = pick(conversationMembers);
      const root = conversationRoots.length > 3 && random() < 0.35 ? pick(conversationRoots.slice(-6)) : null;
      const createdAt = iso(T0 + counter * 1_000);
      db.prepare(
        `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, conversationId, author, sequence, `body ${counter}`, `cm_${id}`, root, createdAt);
      messageIds.push(id);
      const threadRoot = root ?? id;
      db.prepare(
        `INSERT OR IGNORE INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(threadRoot, conversationId, author, root === null ? "root_author" : "reply_author", sequence, createdAt, createdAt);
      if (root === null) {
        conversationRoots.push(id);
        roots.push({ id, conversationId });
      }
      if (random() < 0.3) {
        const mentioned = pick(conversationMembers);
        db.prepare(
          "INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at) VALUES (?, ?, ?, ?)",
        ).run(id, conversationId, mentioned, createdAt);
        db.prepare(
          `INSERT OR IGNORE INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
           VALUES (?, ?, ?, 'mention', ?, ?, ?)`,
        ).run(threadRoot, conversationId, mentioned, sequence - 1, createdAt, createdAt);
      }
      for (const reactor of conversationMembers) {
        if (random() < 0.08) {
          db.prepare(
            "INSERT OR IGNORE INTO message_reactions (message_id, conversation_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)",
          ).run(id, conversationId, reactor, pick(["👍", "🎉", "👀"]), createdAt);
        }
      }
    }
    db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(sequence, conversationId);
    for (const member of conversationMembers) {
      if (random() < 0.85) {
        db.prepare(
          "INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES (?, ?, ?, ?)",
        ).run(conversationId, member, Math.floor(random() * (sequence + 1)), at);
      }
    }
    for (const participant of db
      .prepare("SELECT root_message_id, user_id, read_sequence FROM thread_participants WHERE conversation_id = ?")
      .all(conversationId) as Array<{ root_message_id: string; user_id: string; read_sequence: number }>) {
      if (random() < 0.4) {
        const threadLatest = (
          db
            .prepare("SELECT MAX(sequence) AS latest FROM messages WHERE id = ? OR root_message_id = ?")
            .get(participant.root_message_id, participant.root_message_id) as { latest: number }
        ).latest;
        db.prepare(
          "UPDATE thread_participants SET read_sequence = ? WHERE root_message_id = ? AND user_id = ?",
        ).run(
          Math.max(participant.read_sequence, Math.min(threadLatest, participant.read_sequence + Math.floor(random() * 20))),
          participant.root_message_id,
          participant.user_id,
        );
      }
    }
  }
  // Tombstone some Messages (clearing their relations as the domain does), and
  // deactivate one Member after their Mentions and Reactions exist.
  for (const id of messageIds.filter((_, index) => index % 9 === 4)) {
    db.prepare("DELETE FROM message_mentions WHERE message_id = ?").run(id);
    db.prepare("DELETE FROM message_reactions WHERE message_id = ?").run(id);
    db.prepare("UPDATE messages SET deleted_at = ?, body = '' WHERE id = ?").run(at, id);
  }
  db.prepare("UPDATE memberships SET status = 'deactivated' WHERE user_id = ?").run(users[11]!);

  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
      return {
        toArray: () => rows,
        one: () => rows[0]!,
      };
    },
  };
  return { db, sql, users, conversations, roots, messageIds };
}

function referenceConversationReadState(db: DatabaseSync, conversationId: string, userId: string) {
  const latestSequence = Number(
    (db.prepare("SELECT last_sequence FROM conversations WHERE id = ?").get(conversationId) as { last_sequence: number } | undefined)
      ?.last_sequence ?? 0,
  );
  const position = db
    .prepare("SELECT read_sequence FROM conversation_read_positions WHERE conversation_id = ? AND user_id = ?")
    .get(conversationId, userId) as { read_sequence: number } | undefined;
  const readSequence = Number(position?.read_sequence ?? 0);
  const unread = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages m
        WHERE m.conversation_id = ? AND m.root_message_id IS NULL AND m.deleted_at IS NULL
          AND m.author_id != ? AND m.sequence > ?`,
    )
    .get(conversationId, userId, readSequence) as { count: number };
  const mentions = db
    .prepare(
      `SELECT COUNT(*) AS count FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
        WHERE mm.conversation_id = ? AND mm.mentioned_user_id = ? AND m.deleted_at IS NULL
          AND ((m.root_message_id IS NULL AND m.sequence > ?)
            OR (m.root_message_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM thread_participants tp
               WHERE tp.root_message_id = m.root_message_id AND tp.user_id = mm.mentioned_user_id
                 AND m.sequence <= tp.read_sequence)))`,
    )
    .get(conversationId, userId, readSequence) as { count: number };
  return {
    conversationId,
    readSequence,
    latestSequence,
    unreadCount: Math.min(Number(unread.count), UNREAD_COUNT_CAP),
    unreadMentionCount: Number(mentions.count),
  };
}

function referenceThreadReadState(db: DatabaseSync, conversationId: string, rootMessageId: string, userId: string) {
  const latest = db
    .prepare(
      "SELECT MAX(m.sequence) AS latest_sequence FROM messages m WHERE m.conversation_id = ? AND (m.id = ? OR m.root_message_id = ?)",
    )
    .get(conversationId, rootMessageId, rootMessageId) as { latest_sequence: number | null };
  const latestSequence = Number(latest.latest_sequence ?? 0);
  const participant = db
    .prepare("SELECT read_sequence FROM thread_participants WHERE root_message_id = ? AND user_id = ?")
    .get(rootMessageId, userId) as { read_sequence: number } | undefined;
  if (participant === undefined) {
    return { conversationId, rootMessageId, participant: false, readSequence: null, latestSequence, unreadReplyCount: 0, unreadMentionCount: 0 };
  }
  const readSequence = Number(participant.read_sequence);
  const replies = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages m
        WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL AND m.author_id != ? AND m.sequence > ?`,
    )
    .get(conversationId, rootMessageId, userId, readSequence) as { count: number };
  const mentions = db
    .prepare(
      `SELECT COUNT(*) AS count FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
        WHERE mm.mentioned_user_id = ? AND m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL AND m.sequence > ?`,
    )
    .get(userId, conversationId, rootMessageId, readSequence) as { count: number };
  return {
    conversationId,
    rootMessageId,
    participant: true,
    readSequence,
    latestSequence,
    unreadReplyCount: Number(replies.count),
    unreadMentionCount: Number(mentions.count),
  };
}

describe("batched realtime fanout reads", () => {
  const fixture = createFixture();
  const { db, sql, users, conversations, roots, messageIds } = fixture;

  it("reads every Member's Conversation read state exactly as the per-Member definition", () => {
    for (const conversationId of conversations) {
      const states = readConversationReadStates(sql, conversationId, users);
      expect(states.size).toBe(users.length);
      for (const userId of users) {
        expect(states.get(userId), `${conversationId} ${userId}`).toEqual(
          referenceConversationReadState(db, conversationId, userId),
        );
      }
    }
  });

  it("reads every Member's Thread read state exactly as the per-Member definition", () => {
    for (const root of roots) {
      const states = readThreadReadStates(sql, root.conversationId, root.id, users);
      for (const userId of users) {
        expect(states.get(userId), `${root.id} ${userId}`).toEqual(
          referenceThreadReadState(db, root.conversationId, root.id, userId),
        );
      }
    }
  });

  it("returns each viewer the same Message as a per-viewer read and shares matching views", () => {
    for (const messageId of messageIds) {
      const views = readMessageViews(sql, messageId, users);
      expect(views).not.toBeNull();
      for (const userId of users) {
        expect(views!.forViewer(userId), `${messageId} ${userId}`).toEqual(findMessageById(sql, messageId, userId));
      }
    }
    expect(readMessageViews(sql, "msg_missing", users)).toBeNull();

    const quiet = db
      .prepare(
        `SELECT m.id FROM messages m
          WHERE m.root_message_id IS NULL AND m.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM message_reactions r WHERE r.message_id = m.id)
            AND (SELECT COUNT(*) FROM thread_participants tp WHERE tp.root_message_id = m.id) = 1
          LIMIT 1`,
      )
      .get() as { id: string };
    const views = readMessageViews(sql, quiet.id, users)!;
    const author = (db.prepare("SELECT author_id FROM messages WHERE id = ?").get(quiet.id) as { author_id: string }).author_id;
    const others = users.filter((userId) => userId !== author);
    expect(views.forViewer(others[0]!)).toBe(views.forViewer(others[1]!));
    expect(views.forViewer(author)).not.toBe(views.forViewer(others[0]!));
  });

  it("lists exactly the Users the per-User access check allows", () => {
    for (const conversationId of [...conversations, "cnv_unknown"]) {
      const allowed = users.filter(
        (userId) => checkConversationAccess(sql, conversationId, userId).status === "allowed",
      );
      expect([...readConversationMembers(sql, conversationId).withAccess].sort(), conversationId).toEqual(allowed);
    }
  });

  it("lists every User with access among a Conversation's members, plus only inactive extras", () => {
    for (const conversationId of [...conversations, "cnv_unknown"]) {
      const { all: members, withAccess: access } = readConversationMembers(sql, conversationId);
      for (const userId of access) {
        expect(members, `${conversationId} ${userId}`).toContain(userId);
      }
      for (const userId of members.filter((member) => !access.has(member))) {
        expect(checkConversationAccess(sql, conversationId, userId).status, `${conversationId} ${userId}`).toBe("forbidden");
      }
    }
  });

  it("classifies a batch of sockets' sessions like the single-session rules", () => {
    const now = T0 + 1_000;
    const insert = db.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("ses_ok", users[1]!, "h_ok", iso(T0), iso(T0), iso(T0 + 86_400_000), null);
    insert.run("ses_revoked", users[2]!, "h_revoked", iso(T0), iso(T0), iso(T0 + 86_400_000), iso(T0));
    insert.run("ses_expired", users[3]!, "h_expired", iso(T0), iso(T0), iso(T0), null);
    insert.run("ses_deactivated", users[11]!, "h_deactivated", iso(T0), iso(T0), iso(T0 + 86_400_000), null);
    expect(
      checkSessionUsabilities(
        sql,
        [
          { sessionId: "ses_ok", userId: users[1]! },
          { sessionId: "ses_revoked", userId: users[2]! },
          { sessionId: "ses_expired", userId: users[3]! },
          { sessionId: "ses_deactivated", userId: users[11]! },
          { sessionId: "ses_ok", userId: users[4]! },
          { sessionId: "ses_missing", userId: users[5]! },
          { sessionId: "ses_ok", userId: users[1]! },
        ],
        now,
      ),
    ).toEqual([
      "active",
      "session_revoked",
      "session_revoked",
      "membership_deactivated",
      "session_revoked",
      "session_revoked",
      "active",
    ]);
  });
});

describe("batched realtime fanout reads across batch boundaries", () => {
  const USER_COUNT = 300;
  const POSITION_COUNT = 280;
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  const sql: DomainSqlStorage = {
    exec<T extends Record<string, DomainSqlValue>>(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
      return { toArray: () => rows, one: () => rows[0]! };
    },
  };
  const at = iso(T0);
  const users = Array.from({ length: USER_COUNT }, (_, index) => `usr_${String(index).padStart(3, "0")}`);
  const conversationId = "cnv_big";
  const rootId = "msg_root";
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.prepare(
    "INSERT INTO workspace (singleton, id, name, created_at, updated_at) VALUES (1, 'wsp_1', 'Big', ?, ?)",
  ).run(at, at);
  db.prepare("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)").run(
    conversationId,
    at,
  );
  db.prepare(
    "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, 'big', 'public', 0, ?)",
  ).run(conversationId, at);
  for (const [index, userId] of users.entries()) {
    db.prepare(
      "INSERT INTO users (id, email, handle, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'hash', ?, ?)",
    ).run(userId, `${userId}@example.test`, `h${index}`, `User ${index}`, at, at);
    db.prepare(
      "INSERT INTO memberships (user_id, workspace_id, role, status, created_at, updated_at) VALUES (?, 'wsp_1', 'member', ?, ?, ?)",
    ).run(userId, index % 37 === 36 ? "deactivated" : "active", at, at);
    db.prepare("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)").run(
      conversationId,
      userId,
      at,
    );
  }

  // 320 roots (sequence 1..320) by rotating authors, a Thread of 120 Replies on the first root,
  // and a Mention on every seventh message.
  const rootCount = 320;
  const replyCount = 120;
  for (let sequence = 1; sequence <= rootCount; sequence += 1) {
    const id = sequence === 1 ? rootId : `msg_r${sequence}`;
    insertMessage.run(id, conversationId, users[sequence % USER_COUNT]!, sequence, `root ${sequence}`, `cm_${id}`, null, at);
  }
  for (let reply = 1; reply <= replyCount; reply += 1) {
    const sequence = rootCount + reply;
    insertMessage.run(
      `msg_p${reply}`,
      conversationId,
      users[(reply * 7) % USER_COUNT]!,
      sequence,
      `reply ${reply}`,
      `cm_p${reply}`,
      rootId,
      at,
    );
  }
  const lastSequence = rootCount + replyCount;
  db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(lastSequence, conversationId);
  for (let sequence = 7; sequence <= lastSequence; sequence += 7) {
    const id = sequence <= rootCount ? (sequence === 1 ? rootId : `msg_r${sequence}`) : `msg_p${sequence - rootCount}`;
    db.prepare(
      "INSERT OR IGNORE INTO message_mentions (message_id, conversation_id, mentioned_user_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, conversationId, users[(sequence * 13) % USER_COUNT]!, at);
  }
  db.prepare(
    "DELETE FROM message_mentions WHERE message_id IN (SELECT id FROM messages WHERE sequence % 11 = 5)",
  ).run();
  db.prepare("UPDATE messages SET deleted_at = ?, body = '' WHERE sequence % 11 = 5").run(at);
  // 280 distinct Conversation positions (0..279); the last 20 Users have none.
  for (let index = 0; index < POSITION_COUNT; index += 1) {
    db.prepare(
      "INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at) VALUES (?, ?, ?, ?)",
    ).run(conversationId, users[index]!, index, at);
  }
  // Thread participation for every Member, each at its own position in the Reply range.
  for (const [index, userId] of users.entries()) {
    db.prepare(
      `INSERT INTO thread_participants (root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at)
       VALUES (?, ?, ?, 'reply_author', ?, ?, ?)`,
    ).run(rootId, conversationId, userId, rootCount + (index % (replyCount + 1)), at, at);
  }

  it("reads 300 Users' Conversation and Thread read states exactly as the per-User definitions", () => {
    expect(new Set(db.prepare("SELECT read_sequence FROM conversation_read_positions").all().map((row) => row.read_sequence as number)).size).toBe(POSITION_COUNT);
    const conversationStates = readConversationReadStates(sql, conversationId, users);
    expect(conversationStates.size).toBe(USER_COUNT);
    const threadStates = readThreadReadStates(sql, conversationId, rootId, users);
    expect(threadStates.size).toBe(USER_COUNT);
    for (const userId of users) {
      expect(conversationStates.get(userId), userId).toEqual(
        referenceConversationReadState(db, conversationId, userId),
      );
      expect(threadStates.get(userId), userId).toEqual(
        referenceThreadReadState(db, conversationId, rootId, userId),
      );
    }
  });

  it("classifies 300 sockets' sessions like the single-session rules", () => {
    const now = T0 + 1_000;
    const insert = db.prepare(
      "INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const identities = users.map((userId, index) => {
      const sessionId = `ses_${index}`;
      const revoked = index % 5 === 1 ? iso(T0) : null;
      const expires = index % 7 === 2 ? iso(T0) : iso(T0 + 86_400_000);
      insert.run(sessionId, userId, `h_${index}`, at, at, expires, revoked);
      // Every ninth socket claims another User's session.
      return { sessionId, userId: index % 9 === 4 ? users[(index + 1) % USER_COUNT]! : userId };
    });
    const batched = checkSessionUsabilities(sql, identities, now);
    expect(batched).toHaveLength(USER_COUNT);
    expect(new Set(batched)).toEqual(new Set(["active", "session_revoked", "membership_deactivated"]));
    identities.forEach((identity, index) => {
      expect(batched[index], identity.sessionId).toBe(
        checkSessionUsability(sql, identity.sessionId, identity.userId, now),
      );
    });
  });
});
