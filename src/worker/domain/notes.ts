/**
 * Channel Notes against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Who may do what,
 * the write throttle, and the limit per Channel come from `channel-content`.
 *
 * Every save is kept as its own Yjs update, so nothing is ever overwritten. Now
 * and then the updates of a Note are merged into one, which also drops text that
 * was deleted.
 */
import { readChanges } from "../../shared/note-changes";
import { mergeNoteUpdates } from "../../shared/note-merge";
import { MAX_NOTES_PER_CHANNEL, MAX_NOTE_SIZE, type Note } from "../../shared/notes";
import type { RateLimitConfig } from "../config";
import {
  admitToContent,
  createContent,
  deleteContent,
  listContent,
  openContent,
  readWritten,
  renameContent,
  toPerson,
  type AccessFailure,
  type ChannelRefInput,
  type ContentKind,
  type CreateContentResult,
  type DeleteContentResult,
  type ListContentResult,
  type WriteContentResult,
} from "./channel-content";
import { consumeRateLimit, noteMergeRateLimitBucket, noteWriteRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** Updates of one Note that are stored before they are merged into one. */
export const MAX_STORED_UPDATES = 200;
/** At most one in this many of the saves that a Member may make can be one that merges. */
const SAVES_PER_MERGE = 10;

type NoteRow = {
  id: string;
  conversation_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  version: number;
  creator_id: string;
  creator_handle: string;
  creator_display_name: string;
  creator_avatar_id: string | null;
  editor_id: string;
  editor_handle: string;
  editor_display_name: string;
  editor_avatar_id: string | null;
};

const NOTE_SELECT = `SELECT
    n.id, n.conversation_id, n.name, n.created_at, n.updated_at, n.version,
    c.id AS creator_id,
    c.handle AS creator_handle,
    c.display_name AS creator_display_name,
    c.avatar_id AS creator_avatar_id,
    e.id AS editor_id,
    e.handle AS editor_handle,
    e.display_name AS editor_display_name,
    e.avatar_id AS editor_avatar_id
  FROM notes n
  JOIN users c ON c.id = n.created_by
  JOIN users e ON e.id = n.updated_by`;

function toNote(row: NoteRow): Note {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    createdBy: toPerson(
      row.creator_id,
      row.creator_handle,
      row.creator_display_name,
      row.creator_avatar_id,
    ),
    createdAt: row.created_at,
    updatedBy: toPerson(
      row.editor_id,
      row.editor_handle,
      row.editor_display_name,
      row.editor_avatar_id,
    ),
    updatedAt: row.updated_at,
    version: Number(row.version),
  };
}

const NOTES: ContentKind<Note> = {
  table: "notes",
  limitPerChannel: MAX_NOTES_PER_CHANNEL,
  writeBucket: noteWriteRateLimitBucket,
  find(sql, id) {
    const row = sql.exec<NoteRow>(`${NOTE_SELECT} WHERE n.id = ?`, id).toArray()[0];
    return row === undefined ? null : toNote(row);
  },
  list(sql, conversationId) {
    return sql
      .exec<NoteRow>(
        `${NOTE_SELECT} WHERE n.conversation_id = ? ORDER BY n.created_at, n.id`,
        conversationId,
      )
      .toArray()
      .map(toNote);
  },
  insert(sql, { id, conversationId, name, actingUserId }, now) {
    sql.exec(
      `INSERT INTO notes (
         id, conversation_id, name, created_by, created_at, updated_by, updated_at, version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      id,
      conversationId,
      name,
      actingUserId,
      now,
      actingUserId,
      now,
    );
  },
  rename(sql, { id, name, actingUserId }, now) {
    sql.exec(
      `UPDATE notes SET name = ?, version = version + 1, updated_by = ?, updated_at = ?
        WHERE id = ?`,
      name,
      actingUserId,
      now,
      id,
    );
  },
  deleteInside(sql, id) {
    sql.exec("DELETE FROM note_updates WHERE note_id = ?", id);
  },
};

/** Whether `update` is a well-formed Yjs update that changes something. */
export function isYjsUpdate(update: Uint8Array): boolean {
  try {
    const { structs, deleted } = readChanges([update]);
    return structs.size > 0 || deleted.clients.size > 0;
  } catch {
    return false;
  }
}

function readUpdates(sql: DomainSqlStorage, noteId: string, since: number): Uint8Array[] {
  return sql
    .exec<{ data: ArrayBuffer }>(
      "SELECT data FROM note_updates WHERE note_id = ? AND revision > ? ORDER BY revision",
      noteId,
      since,
    )
    .toArray()
    .map((row) => new Uint8Array(row.data));
}

export type ListNotesInput = ChannelRefInput;
export type ListNotesResult = ListContentResult<Note>;

export function listNotes(sql: DomainSqlStorage, input: ListNotesInput): ListNotesResult {
  return listContent(sql, NOTES, input);
}

export interface NoteRefInput {
  actingUserId: string;
  noteId: string;
}

export interface CreateNoteInput extends NoteRefInput {
  conversationId: string;
  name: string;
}

export type CreateNoteResult = CreateContentResult<Note>;

export function createNote(
  sql: DomainSqlStorage,
  input: CreateNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CreateNoteResult {
  return createContent(sql, NOTES, { ...input, id: input.noteId }, rateLimit, nowMs);
}

export interface RenameNoteInput extends NoteRefInput {
  name: string;
}

export type RenameNoteResult = WriteContentResult<Note>;

export function renameNote(
  sql: DomainSqlStorage,
  input: RenameNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameNoteResult {
  return renameContent(sql, NOTES, { ...input, id: input.noteId }, rateLimit, nowMs);
}

export type DeleteNoteResult = DeleteContentResult<Note>;

export function deleteNote(
  sql: DomainSqlStorage,
  input: NoteRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteNoteResult {
  return deleteContent(sql, NOTES, { ...input, id: input.noteId }, rateLimit, nowMs);
}

export interface GetNoteInput extends NoteRefInput {
  /** Return only what was stored after this version. 0 returns everything. */
  since: number;
}

export type GetNoteResult = { status: "ok"; item: Note; updates: Uint8Array[] } | AccessFailure;

export function getNote(sql: DomainSqlStorage, input: GetNoteInput): GetNoteResult {
  const { actingUserId, noteId, since } = input;
  const open = openContent(sql, NOTES, { actingUserId, id: noteId });
  return open.status === "ok"
    ? { status: "ok", item: open.item, updates: readUpdates(sql, noteId, since) }
    : open;
}

export interface SaveNoteInput extends NoteRefInput {
  /** A Yjs update that passed `isYjsUpdate`. */
  update: Uint8Array;
}

export type SaveNoteResult = WriteContentResult<Note> | { status: "too_large" };

export function saveNote(
  sql: DomainSqlStorage,
  input: SaveNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): SaveNoteResult {
  const { actingUserId, noteId } = input;
  const open = admitToContent(sql, NOTES, { actingUserId, id: noteId }, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const stored = sql
    .exec<{ count: number; size: number }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(length(data)), 0) AS size
         FROM note_updates WHERE note_id = ?`,
      noteId,
    )
    .one();
  let { update } = input;
  if (
    Number(stored.count) >= MAX_STORED_UPDATES ||
    Number(stored.size) + update.length > MAX_NOTE_SIZE
  ) {
    // Every save of a full Note merges up to a megabyte, so these have a lower limit.
    const rate = consumeRateLimit(
      sql,
      {
        bucket: noteMergeRateLimitBucket(actingUserId),
        maxAttempts: Math.ceil(rateLimit.maxAttempts / SAVES_PER_MERGE),
        windowSeconds: rateLimit.windowSeconds,
      },
      nowMs,
    );
    if (!rate.allowed) {
      return { status: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
    }
    // Merged with the new update, so that a full Note still takes deletions.
    update = mergeNoteUpdates([...readUpdates(sql, noteId, 0), update]);
    if (update.length > MAX_NOTE_SIZE) {
      return { status: "too_large" };
    }
    sql.exec("DELETE FROM note_updates WHERE note_id = ?", noteId);
  }
  sql.exec(
    "UPDATE notes SET version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?",
    actingUserId,
    new Date(nowMs).toISOString(),
    noteId,
  );
  const note = readWritten(sql, NOTES, noteId);
  sql.exec(
    "INSERT INTO note_updates (note_id, revision, data) VALUES (?, ?, ?)",
    noteId,
    note.version,
    update,
  );
  return { status: "ok", item: note };
}
