import { readdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The Workspace Durable Object's SQLite file under a workerd data directory. */
export async function workspaceSqlitePath(dataDir: string): Promise<string> {
  const doDir = path.join(dataDir, "confab-Workspace");
  for (const entry of await readdir(doDir)) {
    if (!entry.endsWith(".sqlite")) continue;
    const candidate = path.join(doDir, entry);
    const db = new DatabaseSync(candidate, { readOnly: true });
    try {
      if (
        db
          .prepare("SELECT name FROM sqlite_master WHERE name = 'messages'")
          .get() !== undefined
      )
        return candidate;
    } finally {
      db.close();
    }
  }
  throw new Error(`No Workspace database under ${doDir}`);
}

export interface SeededMessages {
  readonly conversationId: string;
  /** Message IDs, oldest first; IDs sort in the same order as their created_at. */
  readonly ids: readonly string[];
}

/**
 * Inserts `count` Messages into #general, one second apart from 2026-01-01,
 * with bodies from `body`, and marks Migration 18's index rebuild unfinished
 * with none of them indexed, as the migration leaves an upgraded Workspace.
 * workerd must be stopped.
 */
export function seedUnindexedMessages(
  file: string,
  authorId: string,
  count: number,
  body: (index: number) => string,
): SeededMessages {
  const db = new DatabaseSync(file);
  try {
    const general = (
      db
        .prepare(
          "SELECT conversation_id AS id FROM channels WHERE slug = 'general'",
        )
        .get() as { id: string }
    ).id;
    const base = (
      db
        .prepare("SELECT last_sequence AS n FROM conversations WHERE id = ?")
        .get(general) as { n: number }
    ).n;
    const insert = db.prepare(
      `INSERT INTO messages (id, conversation_id, author_id, sequence, body, client_message_id, root_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    const ids: string[] = [];
    db.exec("BEGIN");
    for (let i = 1; i <= count; i += 1) {
      const id = `msg_seed${String(i).padStart(8, "0")}`;
      insert.run(
        id,
        general,
        authorId,
        base + i,
        body(i),
        `cm_seed${i}`,
        new Date(Date.UTC(2026, 0, 1) + i * 1_000).toISOString(),
      );
      ids.push(id);
    }
    db.prepare("UPDATE conversations SET last_sequence = ? WHERE id = ?").run(
      base + count,
      general,
    );
    db.prepare(
      "INSERT INTO search_index_rebuild (singleton, total) SELECT 1, count(*) FROM messages",
    ).run();
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return { conversationId: general, ids };
  } finally {
    db.close();
  }
}

export interface RebuildState {
  /** Whether search_index_rebuild still holds its row. */
  readonly rebuilding: boolean;
  /** The last Message the rebuild indexed, newest first, or null before its first unit. */
  readonly cursor: string | null;
  readonly done: number | null;
  /** Live Messages with a search key. */
  readonly indexed: number;
}

/** Reads the rebuild's committed state; safe while workerd runs. */
export function readRebuildState(file: string): RebuildState {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT message_id, done FROM search_index_rebuild")
      .get() as { message_id: string | null; done: number } | undefined;
    const { n } = db
      .prepare(
        "SELECT count(*) AS n FROM messages WHERE search_key IS NOT NULL AND deleted_at IS NULL",
      )
      .get() as { n: number };
    return {
      rebuilding: row !== undefined,
      cursor: row?.message_id ?? null,
      done: row?.done ?? null,
      indexed: Number(n),
    };
  } finally {
    db.close();
  }
}
