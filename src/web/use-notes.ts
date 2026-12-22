/** Loads a Channel's Notes, or opens one of them. */
import { useCallback, useMemo } from "react";

import type { RealtimeEvent } from "../shared/realtime";
import type { Note, NoteDetailResponse } from "../shared/notes";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import {
  useLiveResourceStore,
  useLiveResourceValue,
  useRetryAfterFailure,
} from "./use-live-resource";
import { useOpenContent, type OpenContent } from "./use-open-content";
import { applyNoteListEvent, upsertNote } from "./note-state";
import { createNote, fetchNote, fetchNotes } from "./notes-api";

export interface NoteList {
  notes: readonly Note[] | null;
  error: string | null;
  retry: () => void;
  create: (name: string) => Promise<Note>;
}

/** A Channel's Notes, kept live by the Channel's page. Empty while `channelId` is null. */
export function useNoteListStore(
  channelId: string | null,
  handlers: AccessEndHandlers,
): LiveResourceStore<readonly Note[]> {
  const load = useMemo(
    () =>
      channelId === null
        ? null
        : async (signal: AbortSignal): Promise<readonly Note[]> =>
            (await fetchNotes(channelId, signal)).notes,
    [channelId],
  );
  const applyEvent = useCallback(
    (notes: readonly Note[], event: RealtimeEvent) =>
      channelId === null ? notes : applyNoteListEvent(notes, channelId, event),
    [channelId],
  );
  return useLiveResourceStore(load, applyEvent, handlers);
}

export function useNoteList(
  channelId: string,
  store: LiveResourceStore<readonly Note[]>,
): NoteList {
  const { value, error, retry, change } = useLiveResourceValue(store);
  useRetryAfterFailure(store);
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
