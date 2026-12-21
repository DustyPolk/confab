import { channelProjectsPath, handleSpaLinkClick } from "./router";

export interface ChannelTabsProps {
  slug: string;
  /** Path of the Channel's Messages (`/` for `#general`). */
  messagesPath: string;
  active: "messages" | "projects";
  onNavigate: (path: string) => void;
}

/** Switches one Channel between its Messages and its Projects. */
export function ChannelTabs({
  slug,
  messagesPath,
  active,
  onNavigate,
}: ChannelTabsProps): React.JSX.Element {
  const tabs = [
    { key: "messages", label: "Messages", path: messagesPath },
    { key: "projects", label: "Projects", path: channelProjectsPath(slug) },
  ] as const;
  return (
    <nav className="channel-tabs" aria-label={`#${slug} sections`}>
      {tabs.map((tab) => (
        <a
          key={tab.key}
          className="channel-tab"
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
