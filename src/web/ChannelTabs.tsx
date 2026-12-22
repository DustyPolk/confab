import { useConnection } from "./connection";
import {
  channelNotesPath,
  channelProjectsPath,
  channelWhiteboardsPath,
  handleSpaLinkClick,
} from "./router";

export interface ChannelTabsProps {
  slug: string;
  /** Path of the Channel's Messages (`/` for `#general`). */
  messagesPath: string;
  active: "messages" | "notes" | "projects" | "whiteboards";
  onNavigate: (path: string) => void;
}

/** Switches one Channel between its Messages, Notes, Projects, and Whiteboards. */
export function ChannelTabs({
  slug,
  messagesPath,
  active,
  onNavigate,
}: ChannelTabsProps): React.JSX.Element {
  const { serverReached } = useConnection();
  const tabs = [
    { key: "messages", label: "Messages", path: messagesPath },
    { key: "notes", label: "Notes", path: channelNotesPath(slug) },
    { key: "projects", label: "Projects", path: channelProjectsPath(slug) },
    { key: "whiteboards", label: "Whiteboards", path: channelWhiteboardsPath(slug) },
  ] as const;
  return (
    <nav className="channel-tabs" aria-label={`#${slug} sections`}>
      {tabs.map((tab) => (
        <a
          key={tab.key}
          className="channel-tab"
          inert={!serverReached && tab.key !== "messages"}
          href={tab.path}
          aria-current={tab.key === active ? "page" : undefined}
          onClick={(event) => handleSpaLinkClick(event, tab.path, onNavigate)}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}
