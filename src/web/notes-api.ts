/** HTTP client for Channel Notes. */
import {
  NOTE_FORMAT,
  encodeUpdate,
  type DeleteNoteResponse,
  type NoteDetailResponse,
  type NoteListResponse,
  type NoteResponse,
} from "../shared/notes";
import { requestJson } from "./api";

/** Browsers let requests with a small body finish after the page is gone, up to 64 KiB. */
const KEEPALIVE_MAX_LENGTH = 60_000;

const notesPath = (channelId: string): string =>
  `/api/channels/${encodeURIComponent(channelId)}/notes`;
const notePath = (noteId: string): string => `/api/notes/${encodeURIComponent(noteId)}`;

export function fetchNotes(channelId: string, signal?: AbortSignal): Promise<NoteListResponse> {
  return requestJson(notesPath(channelId), { method: "GET", signal });
}

export function createNote(channelId: string, name: string): Promise<NoteResponse> {
  return requestJson(notesPath(channelId), { method: "POST", body: JSON.stringify({ name }) });
}

/** The Note with at least what changed after version `since`; 0 for everything. */
export function fetchNote(
  noteId: string,
  since: number,
  signal?: AbortSignal,
): Promise<NoteDetailResponse> {
  return requestJson(`${notePath(noteId)}?since=${since}`, { method: "GET", signal });
}

export function renameNote(noteId: string, name: string): Promise<NoteResponse> {
  return requestJson(notePath(noteId), { method: "PATCH", body: JSON.stringify({ name }) });
}

export function deleteNote(noteId: string): Promise<DeleteNoteResponse> {
  return requestJson(notePath(noteId), { method: "DELETE" });
}

export function saveNote(noteId: string, update: Uint8Array): Promise<NoteResponse> {
  const body = JSON.stringify({ format: NOTE_FORMAT, update: encodeUpdate(update) });
  return requestJson(`${notePath(noteId)}/updates`, {
    method: "POST",
    body,
    keepalive: body.length <= KEEPALIVE_MAX_LENGTH,
  });
}
