import { lazy, useState } from "react";

import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { NOTE_FORMAT, NOTE_NAME_MAX_LENGTH } from "../shared/notes";
import { ContentFrame } from "./ContentFrame";
import type { SyncStatus } from "./content-sync";
import { NoteIcon } from "./Icons";
import { deleteNote, renameNote } from "./notes-api";
import { useRealtime } from "./realtime";
import { channelNotesPath } from "./router";
import type { ChannelContentHandlers } from "./use-live-resource";
import { useOpenNote } from "./use-notes";

const NoteEditor = lazy(() => import("./NoteEditor"));

export interface NoteViewProps extends ChannelContentHandlers {
  channel: ChannelSummary;
  session: AuthSessionResponse;
  members: readonly MemberDirectoryEntry[] | null;
  noteId: string;
  onNavigate: (path: string) => void;
}

/** One open Note: its name, whether it is saved, and the editor. */
export function NoteView({
  channel,
  session,
  members,
  noteId,
  onNavigate,
  onSignedOut,
  onAccessLost,
}: NoteViewProps): React.JSX.Element {
  const open = useOpenNote(noteId, { onSignedOut, onAccessLost });
  const { reconnectCount } = useRealtime();
  const [status, setStatus] = useState<SyncStatus>({ kind: "saved" });
  const { item: note, loaded } = open;
  // This tab's editor would remove what it does not know from the text, for everyone.
  const outdated = loaded !== null && loaded.detail.format !== NOTE_FORMAT;

  return (
    <ContentFrame
      noun="note"
      icon={<NoteIcon size={18} className="project-icon" />}
      channel={channel}
      session={session}
      members={members}
      listPath={channelNotesPath(channel.slug)}
      item={note}
      gone={open.gone}
      error={outdated ? "Confab was updated. Reload the page to open this note." : open.error}
      onRetry={outdated ? () => window.location.reload() : open.retry}
      status={status}
      nameMaxLength={NOTE_NAME_MAX_LENGTH}
      loses="its text"
      onDelete={async () => {
        await deleteNote(noteId);
      }}
      onNavigate={onNavigate}
      onSignedOut={onSignedOut}
    >
      {note === null || loaded === null || outdated
        ? null
        : (attempt) => (
            <NoteEditor
              loaded={loaded}
              note={note}
              reconnectCount={reconnectCount}
              onRename={(name) =>
                attempt(async () => {
                  open.received((await renameNote(noteId, name)).note);
                })
              }
              onStatus={setStatus}
              onReceived={open.received}
              onLost={open.lost}
            />
          )}
    </ContentFrame>
  );
}
