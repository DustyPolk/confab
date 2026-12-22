/** Pure state rules for the Note list: folding events in, newest copy wins. */
import type { RealtimeEvent } from "../shared/realtime";
import type { Note } from "../shared/notes";

export function newerNote(current: Note, incoming: Note): Note {
  return incoming.version >= current.version ? incoming : current;
}

export function upsertNote(
  notes: readonly Note[],
  note: Note,
): readonly Note[] {
  return notes.some((entry) => entry.id === note.id)
    ? notes.map((entry) =>
        entry.id === note.id ? newerNote(entry, note) : entry,
      )
    : [...notes, note];
}

/** A Channel's Note list after an event. */
export function applyNoteListEvent(
  notes: readonly Note[],
  channelId: string,
  event: RealtimeEvent,
): readonly Note[] {
  if (event.type !== "note.updated" || event.payload.conversationId !== channelId) {
    return notes;
  }
  const { note, noteId } = event.payload;
  return note === null
    ? notes.filter((entry) => entry.id !== noteId)
    : upsertNote(notes, note);
}
