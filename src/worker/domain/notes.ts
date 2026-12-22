/**
 * Channel Notes against the Workspace DO database.
 *
 * Callers run these functions inside one DO `transactionSync`. Rules enforced:
 * - Channel membership is the only access boundary, for reads and writes
 *   (ADR-0003). An unknown Note and one in a private Channel the caller cannot
 *   see are indistinguishable (`not_found`).
 * - Any Channel member can create, rename, and write in Notes. Deleting a whole
 *   one follows `canDeleteFromChannel`.
 * - Every save is kept as its own Yjs update, so nothing is ever overwritten.
 *   Now and then the updates of a Note are merged into one, which also drops
 *   text that was deleted.
 */
import * as Y from "yjs";

import { MAX_NOTES_PER_CHANNEL, MAX_NOTE_SIZE, type Note } from "../../shared/notes";
import type { RateLimitConfig } from "../config";
import { isActiveMember } from "./auth";
import {
  admitWrite,
  canDeleteFromChannel,
  checkChannelAccess,
  toPerson,
  type AccessFailure,
  type RateLimited,
} from "./channel-content";
import { noteWriteRateLimitBucket } from "./rate-limit";
import type { DomainSqlStorage } from "./sql-storage";

/** Updates of one Note that are stored before they are merged into one. */
export const MAX_STORED_UPDATES = 200;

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

function findNote(sql: DomainSqlStorage, noteId: string): Note | null {
  const row = sql.exec<NoteRow>(`${NOTE_SELECT} WHERE n.id = ?`, noteId).toArray()[0];
  return row === undefined ? null : toNote(row);
}

function readNote(sql: DomainSqlStorage, noteId: string): Note {
  const note = findNote(sql, noteId);
  if (note === null) {
    throw new Error("Note write did not leave a readable Note.");
  }
  return note;
}

/** Whether `update` is a well-formed Yjs update that changes something. */
export function isYjsUpdate(update: Uint8Array): boolean {
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    return structs.length > 0 || ds.clients.size > 0;
  } catch {
    return false;
  }
}

/**
 * One update with the same text as all of `updates`. Loading them into a
 * document, unlike `Y.mergeUpdates`, leaves out the content of deleted text.
 */
export function mergeNoteUpdates(updates: readonly Uint8Array[]): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.transact(() => updates.forEach((update) => Y.applyUpdate(doc, update)));
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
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

export interface ListNotesInput {
  actingUserId: string;
  conversationId: string;
}

export type ListNotesResult = { status: "ok"; notes: Note[] } | AccessFailure;

export function listNotes(sql: DomainSqlStorage, input: ListNotesInput): ListNotesResult {
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const rows = sql
    .exec<NoteRow>(
      `${NOTE_SELECT} WHERE n.conversation_id = ? ORDER BY n.created_at, n.id`,
      input.conversationId,
    )
    .toArray();
  return { status: "ok", notes: rows.map(toNote) };
}

export interface CreateNoteInput {
  actingUserId: string;
  conversationId: string;
  noteId: string;
  name: string;
}

export type CreateNoteResult =
  | { status: "ok"; note: Note }
  | { status: "limit_reached" }
  | AccessFailure
  | RateLimited;

export function createNote(
  sql: DomainSqlStorage,
  input: CreateNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): CreateNoteResult {
  const refused = admitWrite(sql, input.actingUserId, noteWriteRateLimitBucket, rateLimit, nowMs);
  if (refused !== null) {
    return refused;
  }
  const access = checkChannelAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const { count } = sql
    .exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM notes WHERE conversation_id = ?",
      input.conversationId,
    )
    .one();
  if (Number(count) >= MAX_NOTES_PER_CHANNEL) {
    return { status: "limit_reached" };
  }
  const now = new Date(nowMs).toISOString();
  sql.exec(
    `INSERT INTO notes (
       id, conversation_id, name, created_by, created_at, updated_by, updated_at, version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    input.noteId,
    input.conversationId,
    input.name,
    input.actingUserId,
    now,
    input.actingUserId,
    now,
  );
  return { status: "ok", note: readNote(sql, input.noteId) };
}

export interface NoteRefInput {
  actingUserId: string;
  noteId: string;
}

type OpenNote =
  | { status: "ok"; note: Note; visibility: "public" | "private" }
  | AccessFailure;

function openNote(sql: DomainSqlStorage, input: NoteRefInput): OpenNote {
  const note = findNote(sql, input.noteId);
  if (note === null) {
    return { status: "not_found" };
  }
  const access = checkChannelAccess(sql, note.conversationId, input.actingUserId);
  return access.status === "allowed"
    ? { status: "ok", note, visibility: access.visibility }
    : access;
}

function admitToNote(
  sql: DomainSqlStorage,
  input: NoteRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number,
): OpenNote | RateLimited {
  return (
    admitWrite(sql, input.actingUserId, noteWriteRateLimitBucket, rateLimit, nowMs) ??
    openNote(sql, input)
  );
}

export interface GetNoteInput extends NoteRefInput {
  /** Return only what was stored after this version. 0 returns everything. */
  since: number;
}

export type GetNoteResult =
  | { status: "ok"; note: Note; updates: Uint8Array[] }
  | AccessFailure;

export function getNote(sql: DomainSqlStorage, input: GetNoteInput): GetNoteResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const open = openNote(sql, input);
  return open.status === "ok"
    ? { status: "ok", note: open.note, updates: readUpdates(sql, input.noteId, input.since) }
    : open;
}

/** Counts one more change by this Member, and returns the Note after it. */
function touchNote(sql: DomainSqlStorage, input: NoteRefInput, nowMs: number): Note {
  sql.exec(
    "UPDATE notes SET version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?",
    input.actingUserId,
    new Date(nowMs).toISOString(),
    input.noteId,
  );
  return readNote(sql, input.noteId);
}

export interface RenameNoteInput extends NoteRefInput {
  name: string;
}

export type RenameNoteResult = { status: "ok"; note: Note } | AccessFailure | RateLimited;

export function renameNote(
  sql: DomainSqlStorage,
  input: RenameNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): RenameNoteResult {
  const open = admitToNote(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  sql.exec("UPDATE notes SET name = ? WHERE id = ?", input.name, input.noteId);
  return { status: "ok", note: touchNote(sql, input, nowMs) };
}

export type DeleteNoteResult =
  | { status: "ok"; noteId: string; conversationId: string }
  | { status: "not_allowed" }
  | AccessFailure
  | RateLimited;

/** Deletes a Note with its text. */
export function deleteNote(
  sql: DomainSqlStorage,
  input: NoteRefInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): DeleteNoteResult {
  const open = admitToNote(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { conversationId, createdBy } = open.note;
  if (
    !canDeleteFromChannel(sql, open.visibility, conversationId, createdBy.id, input.actingUserId)
  ) {
    return { status: "not_allowed" };
  }
  sql.exec("DELETE FROM note_updates WHERE note_id = ?", input.noteId);
  sql.exec("DELETE FROM notes WHERE id = ?", input.noteId);
  return { status: "ok", noteId: input.noteId, conversationId };
}

export interface SaveNoteInput extends NoteRefInput {
  /** A Yjs update that passed `isYjsUpdate`. */
  update: Uint8Array;
}

export type SaveNoteResult =
  | { status: "ok"; note: Note }
  | { status: "too_large" }
  | AccessFailure
  | RateLimited;

export function saveNote(
  sql: DomainSqlStorage,
  input: SaveNoteInput,
  rateLimit: RateLimitConfig,
  nowMs: number = Date.now(),
): SaveNoteResult {
  const open = admitToNote(sql, input, rateLimit, nowMs);
  if (open.status !== "ok") {
    return open;
  }
  const { noteId } = input;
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
    // Merged with the new update, so that a full Note still takes deletions.
    update = mergeNoteUpdates([...readUpdates(sql, noteId, 0), update]);
    if (update.length > MAX_NOTE_SIZE) {
      return { status: "too_large" };
    }
    sql.exec("DELETE FROM note_updates WHERE note_id = ?", noteId);
  }
  const note = touchNote(sql, input, nowMs);
  sql.exec(
    "INSERT INTO note_updates (note_id, revision, data) VALUES (?, ?, ?)",
    noteId,
    note.version,
    update,
  );
  return { status: "ok", note };
}
