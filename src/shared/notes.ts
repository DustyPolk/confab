/**
 * Shared contract for Channel Notes: DTOs, limits, body validators, and the
 * realtime payload guard.
 *
 * A Note belongs to exactly one Channel, and Channel membership is its only
 * access boundary (ADR-0003). DMs have no Notes.
 *
 * The text is a Yjs document. Every edit is a Yjs update, and updates give the
 * same text in whatever order they are applied, so two Members can write in the
 * same paragraph. The server stores updates without reading the text.
 */
import type { MessageAuthor } from "./api";
import { hasExactKeys } from "./avatar";
import { isAuthor, isCount, isRecord, isText } from "./projects";

export const MAX_NOTES_PER_CHANNEL = 200;
export const NOTE_NAME_MAX_LENGTH = 100;
/** Stored size of one Note, in bytes of Yjs updates. */
export const MAX_NOTE_SIZE = 1024 * 1024;
/** Body of one save request, in bytes: a whole Note in base64, with room to spare. */
export const MAX_NOTE_SAVE_BYTES = 1536 * 1024;

/**
 * Version of the text format that the editor writes. An editor leaves out what
 * it does not know and can remove it for everyone, so a tab that is older than
 * the server has to stop before it opens or saves a Note. Raise this whenever
 * the editor gains a node, a mark, or an attribute, and add the new one to
 * `note-changes.ts`.
 */
export const NOTE_FORMAT = 1;

/** `version` grows with every change to the Note or its text. */
export interface Note {
  id: string;
  conversationId: string;
  name: string;
  createdBy: MessageAuthor;
  createdAt: string;
  updatedBy: MessageAuthor;
  updatedAt: string;
  version: number;
}

/** Response of GET /api/channels/:channelId/notes (oldest first). */
export interface NoteListResponse {
  notes: Note[];
}

/** Response of Note creation, rename, and save. */
export interface NoteResponse {
  note: Note;
}

/**
 * Response of GET /api/notes/:noteId. `updates` are Yjs updates in base64.
 * Without `since` they are the whole text. With `since` they hold at least what
 * changed after that Note version; applying an update twice does no harm.
 */
export interface NoteDetailResponse {
  note: Note;
  format: number;
  updates: string[];
}

export interface DeleteNoteResponse {
  noteId: string;
}

/**
 * `note.updated`: a Note was created, renamed, written in, or (`note` null)
 * deleted. The text is not in the event: whoever has the Note open fetches what
 * changed since the version they have.
 */
export interface NoteUpdatedPayload {
  conversationId: string;
  noteId: string;
  note: Note | null;
}

type Fields = Record<string, string>;
export type NoteInputResult<T> = { ok: true; values: T } | { ok: false; fields: Fields };

/** Validates `{ name }` for Note creation and rename. */
export function validateNoteInput(raw: Record<string, unknown>): NoteInputResult<{ name: string }> {
  const fields: Fields = {};
  for (const key of Object.keys(raw)) {
    if (key !== "name") {
      fields[key] = "Unsupported field.";
    }
  }
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/gu, " ").trim() : "";
  const length = Array.from(name).length;
  if (length === 0) {
    fields.name = "Note name is required.";
  } else if (length > NOTE_NAME_MAX_LENGTH) {
    fields.name = `Note name must be at most ${NOTE_NAME_MAX_LENGTH} characters.`;
  } else if (/\p{Cc}/u.test(name)) {
    fields.name = "Note name must not contain control characters.";
  }
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, values: { name } };
}

/** Validates `{ format, update }` for a save. The update's content is checked by the Worker. */
export function validateSaveNoteInput(
  raw: Record<string, unknown>,
): NoteInputResult<{ format: number; update: Uint8Array }> {
  if (!hasExactKeys(raw, ["format", "update"]) || !isCount(raw.format)) {
    return { ok: false, fields: { update: "Send a format and an update." } };
  }
  const update = typeof raw.update === "string" ? decodeUpdate(raw.update) : null;
  return update === null || update.length === 0
    ? { ok: false, fields: { update: "The update is not valid base64." } }
    : { ok: true, values: { format: raw.format, update } };
}

/** Arguments per `String.fromCharCode` call; engines limit how many they take. */
const CHUNK = 8_192;

export function encodeUpdate(update: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < update.length; start += CHUNK) {
    binary += String.fromCharCode(...update.subarray(start, start + CHUNK));
  }
  return btoa(binary);
}

export function decodeUpdate(text: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

const NOTE_KEYS = [
  "conversationId",
  "createdAt",
  "createdBy",
  "id",
  "name",
  "updatedAt",
  "updatedBy",
  "version",
] as const;

function isNote(value: unknown): value is Note {
  return (
    isRecord(value) &&
    hasExactKeys(value, NOTE_KEYS) &&
    isText(value.id) &&
    isText(value.conversationId) &&
    isText(value.name) &&
    isAuthor(value.createdBy) &&
    isText(value.createdAt) &&
    isAuthor(value.updatedBy) &&
    isText(value.updatedAt) &&
    isCount(value.version)
  );
}

export function isNoteUpdatedPayload(value: unknown): value is NoteUpdatedPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["conversationId", "note", "noteId"]) &&
    isText(value.conversationId) &&
    isText(value.noteId) &&
    (value.note === null ||
      (isNote(value.note) &&
        value.note.id === value.noteId &&
        value.note.conversationId === value.conversationId))
  );
}
