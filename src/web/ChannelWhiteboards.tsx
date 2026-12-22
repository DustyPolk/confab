import type { AuthSessionResponse, ChannelSummary, MemberDirectoryEntry } from "../shared/api";
import { WHITEBOARD_NAME_MAX_LENGTH, type Whiteboard } from "../shared/whiteboards";
import { ContentList, type ContentColumn } from "./ContentList";
import { CalendarIcon, TitleIcon, UsersIcon, WhiteboardIcon } from "./Icons";
import { channelWhiteboardsPath, handleSpaLinkClick } from "./router";
import { PersonLabel } from "./TaskFieldControls";
import type { AccessEndHandlers, LiveResourceStore } from "./live-resource";
import { useWhiteboardList } from "./use-whiteboards";
import { WhiteboardView } from "./WhiteboardView";

export interface ChannelWhiteboardsProps extends AccessEndHandlers {
  /** Kept by the Channel's page, so that coming back to this section shows it at once. */
  list: LiveResourceStore<readonly Whiteboard[]>;
  channel: ChannelSummary;
  session: AuthSessionResponse;
  members: readonly MemberDirectoryEntry[] | null;
  whiteboardId: string | null;
  onNavigate: (path: string) => void;
}

const LIST_COLUMNS: readonly ContentColumn[] = [
  { name: "Whiteboard name", icon: <TitleIcon size={16} /> },
  { name: "Last drawn on", icon: <CalendarIcon size={16} /> },
  { name: "Created by", icon: <UsersIcon size={16} /> },
];

const DAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
});

/** The Whiteboards section of one joined Channel: the list, or one open Whiteboard. */
export function ChannelWhiteboards(props: ChannelWhiteboardsProps): React.JSX.Element {
  const { channel, session, members, whiteboardId, onNavigate, onSignedOut, onAccessLost } = props;
  return whiteboardId === null ? (
    <WhiteboardList {...props} />
  ) : (
    <WhiteboardView
      key={whiteboardId}
      channel={channel}
      session={session}
      members={members}
      whiteboardId={whiteboardId}
      onNavigate={onNavigate}
      onSignedOut={onSignedOut}
      onAccessLost={onAccessLost}
    />
  );
}

function WhiteboardList({
  list: store,
  channel,
  onNavigate,
  onSignedOut,
}: ChannelWhiteboardsProps): React.JSX.Element {
  const list = useWhiteboardList(channel.id, store);
  return (
    <ContentList
      noun="whiteboard"
      title="Whiteboards"
      icon={<WhiteboardIcon size={30} className="project-icon" />}
      columns={LIST_COLUMNS}
      items={list.whiteboards}
      error={list.error}
      onRetry={list.retry}
      renderRow={(whiteboard) => (
        <WhiteboardRow
          key={whiteboard.id}
          whiteboard={whiteboard}
          href={channelWhiteboardsPath(channel.slug, whiteboard.id)}
          onNavigate={onNavigate}
        />
      )}
      nameMaxLength={WHITEBOARD_NAME_MAX_LENGTH}
      onCreate={async (name) => {
        const whiteboard = await list.create(name);
        onNavigate(channelWhiteboardsPath(channel.slug, whiteboard.id));
      }}
      emptyTitle={`No whiteboards in #${channel.slug} yet`}
      onSignedOut={onSignedOut}
    />
  );
}

function WhiteboardRow({
  whiteboard,
  href,
  onNavigate,
}: {
  whiteboard: Whiteboard;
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
          <WhiteboardIcon size={16} className="project-row-icon" />
          <span className="task-name-text">{whiteboard.name}</span>
        </a>
      </th>
      <td>
        <span className="property">{DAY_FORMAT.format(new Date(whiteboard.updatedAt))}</span>
      </td>
      <td>
        <span className="property">
          <PersonLabel person={whiteboard.createdBy} />
        </span>
      </td>
    </tr>
  );
}
