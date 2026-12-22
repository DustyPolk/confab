/** Loads a Channel's Notes, or opens one of them. */
import { useCallback } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import type { Note, NoteDetailResponse } from "../shared/notes";
import type { AccessEndHandlers } from "./live-resource";
import { useLiveResource } from "./use-live-resource";
import { useOpenContent, type OpenContent } from "./use-open-content";
import { applyNoteListEvent, upsertNote } from "./note-state";
import { createNote, fetchNote, fetchNotes } from "./notes-api";

export interface NoteList {
  notes: readonly Note[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Note>;
}

export function useNoteList(
  channelId: string,
  handlers: AccessEndHandlers,
): NoteList {
  const load = useCallback(
    async (signal: AbortSignal): Promise<readonly Note[]> =>
      (await fetchNotes(channelId, signal)).notes,
    [channelId],
  );
  const applyEvent = useCallback(
    (notes: readonly Note[], event: RealtimeEvent) =>
      applyNoteListEvent(notes, channelId, event),
    [channelId],
  );
  const { value, error, retry, change } = useLiveResource(load, applyEvent, handlers);
  const create = useCallback(
    async (name: string): Promise<Note> => {
      const { note } = await createNote(channelId, name);
      change((notes) => upsertNote(notes, note));
      return note;
    },
    [channelId, change],
  );
  return { notes: value, error, retry, create };
}

const selectNote = (event: RealtimeEvent, noteId: string) =>
  event.type === "note.updated" && event.payload.noteId === noteId
    ? { item: event.payload.note }
    : null;
const loadNote = async (noteId: string, signal: AbortSignal) => {
  const detail = await fetchNote(noteId, 0, signal);
  return { item: detail.note, detail };
};

export function useOpenNote(
  noteId: string,
  handlers: AccessEndHandlers,
): OpenContent<Note, NoteDetailResponse> {
  return useOpenContent(noteId, loadNote, selectNote, handlers);
}
