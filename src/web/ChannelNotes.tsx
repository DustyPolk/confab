import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { NOTE_NAME_MAX_LENGTH, type Note } from "../shared/notes";
import { ContentList, type ContentColumn } from "./ContentList";
import { CalendarIcon, NoteIcon, TitleIcon, UsersIcon } from "./Icons";
import { NoteView } from "./NoteView";
import { channelNotesPath, handleSpaLinkClick } from "./router";
import { PersonLabel } from "./TaskFieldControls";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import { useNoteList } from "./use-notes";

export interface ChannelNotesProps extends AccessEndHandlers {
  /** Kept by the Channel's page, so that coming back to this section shows it at once. */
  list: LiveResourceStore<readonly Note[]>;
  channel: ChannelSummary;
  session: AuthSessionResponse;
  members: readonly MemberDirectoryEntry[] | null;
  noteId: string | null;
  onNavigate: (path: string) => void;
}

const LIST_COLUMNS: readonly ContentColumn[] = [
  { name: "Note name", icon: <TitleIcon size={16} /> },
  { name: "Last edited", icon: <CalendarIcon size={16} /> },
  { name: "Edited by", icon: <UsersIcon size={16} /> },
];

const DAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
});

/** The Notes section of one joined Channel: the list, or one open Note. */
export function ChannelNotes(props: ChannelNotesProps): React.JSX.Element {
  const { channel, session, members, noteId, onNavigate, onSignedOut, onAccessLost } = props;
  return noteId === null ? (
    <NoteList {...props} />
  ) : (
    <NoteView
      key={noteId}
      channel={channel}
      session={session}
      members={members}
      noteId={noteId}
      onNavigate={onNavigate}
      onSignedOut={onSignedOut}
      onAccessLost={onAccessLost}
    />
  );
}

function NoteList({
  list: store,
  channel,
  onNavigate,
  onSignedOut,
}: ChannelNotesProps): React.JSX.Element {
  const list = useNoteList(channel.id, store);
  return (
    <ContentList
      noun="note"
      title="Notes"
      icon={<NoteIcon size={30} className="project-icon" />}
      columns={LIST_COLUMNS}
      items={list.notes}
      error={list.error}
      onRetry={list.retry}
      renderRow={(note) => (
        <NoteRow
          key={note.id}
          note={note}
          href={channelNotesPath(channel.slug, note.id)}
          onNavigate={onNavigate}
        />
      )}
      nameMaxLength={NOTE_NAME_MAX_LENGTH}
      onCreate={async (name) => {
        const note = await list.create(name);
        onNavigate(channelNotesPath(channel.slug, note.id));
      }}
      emptyTitle={`No notes in #${channel.slug} yet`}
      onSignedOut={onSignedOut}
    />
  );
}

function NoteRow({
  note,
  href,
  onNavigate,
}: {
  note: Note;
  href: string;
  onNavigate: (path: string) => void;
}): React.JSX.Element {
  return (
    <tr>
      <th scope="row">
        <a
          className="task-name"
          href={href}
          onClick={(event) => handleSpaLinkClick(event, href, onNavigate)}
        >
          <NoteIcon size={16} className="project-row-icon" />
          <span className="task-name-text">{note.name}</span>
        </a>
      </th>
      <td>
        <span className="property">{DAY_FORMAT.format(new Date(note.updatedAt))}</span>
      </td>
      <td>
        <span className="property">
          <PersonLabel person={note.updatedBy} />
        </span>
      </td>
    </tr>
  );
}
