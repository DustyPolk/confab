import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../../../src/worker/migrations.ts";
const db = new DatabaseSync(":memory:");
for (const m of MIGRATIONS) for (const s of m.statements) db.exec(s);
const q = (s: string) => { try { console.log((db.prepare("EXPLAIN QUERY PLAN " + s).all() as any[]).map(r => r.detail).join(" | ")); } catch (e) { console.log("ERR", (e as Error).message); } };
q(`SELECT MAX(latest_sequence) AS latest_sequence FROM (
  SELECT sequence AS latest_sequence FROM messages WHERE id = ? AND conversation_id = ?
  UNION ALL
  SELECT MAX(sequence) FROM messages WHERE conversation_id = ? AND root_message_id = ?)`);
q(`SELECT 1 AS present FROM messages WHERE id = ? AND conversation_id = ? AND author_id = ?
  UNION ALL SELECT 1 FROM messages WHERE conversation_id = ? AND root_message_id = ? AND author_id = ? LIMIT 1`);
q(`SELECT 1 AS present FROM messages m JOIN message_mentions mm ON mm.message_id = m.id WHERE m.id = ? AND m.conversation_id = ? AND m.deleted_at IS NULL AND mm.mentioned_user_id = ?
  UNION ALL SELECT 1 FROM messages m JOIN message_mentions mm ON mm.message_id = m.id WHERE m.conversation_id = ? AND m.root_message_id = ? AND m.deleted_at IS NULL AND mm.mentioned_user_id = ? LIMIT 1`);
try {
  db.exec(`CREATE TRIGGER probe BEFORE UPDATE OF read_sequence ON thread_participants
    WHEN NEW.read_sequence > (SELECT MAX(latest_sequence) FROM (
      SELECT m.sequence AS latest_sequence FROM messages m WHERE m.id = NEW.root_message_id AND m.conversation_id = NEW.conversation_id
      UNION ALL
      SELECT MAX(m.sequence) FROM messages m WHERE m.conversation_id = NEW.conversation_id AND m.root_message_id = NEW.root_message_id))
    BEGIN SELECT RAISE(ABORT, 'x'); END`);
  console.log("trigger with correlated derived table: created");
} catch (e) { console.log("trigger ERR", (e as Error).message); }
