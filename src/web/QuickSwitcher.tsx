import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ChannelSummary,
  ConversationSummary,
  MemberDirectoryEntry,
} from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import { formatUnreadBadgeCount } from "../shared/read-state";
import {
  AtSignIcon,
  BookmarkIcon,
  ClockIcon,
  CompassIcon,
  ComposeIcon,
  HashIcon,
  LockIcon,
  MailIcon,
  ReplyThreadIcon,
  SearchIcon,
  SlidersIcon,
  SmilePlusIcon,
  UsersIcon,
} from "./Icons";
import { DirectMessageAvatar } from "./DirectMessageAvatar";
import { formatShortcut } from "./shortcuts";
import { useUserIdentity } from "./user-identity";
import {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  HOME_PATH,
  CUSTOM_EMOJI_PATH,
  LATER_PATH,
  SCHEDULED_PATH,
  THREADS_PATH,
  MENTIONS_PATH,
  SEARCH_PATH,
  buildSearchPath,
  channelPath,
  dmConversationPath,
} from "./router";

export interface QuickSwitcherAdminCapability {
  manageMembers: boolean;
  manageInvites: boolean;
  manageWorkspace: boolean;
}

export interface QuickSwitcherProps {
  workspaceName: string;
  channels: readonly ChannelSummary[];
  conversations: readonly ConversationSummary[];
  capabilities: QuickSwitcherAdminCapability;
  onSelectPath: (path: string) => void;
  onClose: () => void;
}

type QuickSwitcherItem =
  | {
      kind: "channel";
      id: string;
      path: string;
      title: string;
      searchText: string;
      meta: string;
      visibility: "public" | "private";
      unreadCount: number;
      unreadMentionCount: number;
    }
  | {
      kind: "dm";
      id: string;
      path: string;
      title: string;
      searchText: string;
      meta: string;
      people: readonly MemberDirectoryEntry[];
      unreadCount: number;
      unreadMentionCount: number;
    }
  | {
      kind: "action";
      id: string;
      path: string;
      title: string;
      searchText: string;
      meta: string;
      icon: "threads" | "mentions" | "later" | "scheduled" | "search" | "directory" | "new_dm" | "custom_emoji" | "members" | "invites" | "workspace";
    };

/**
 * Slack-style `Cmd/Ctrl+K` Quick Switcher over already-loaded Channels, DMs,
 * and Workspace pages. Strictly client-side (zero extra network requests).
 */
export function QuickSwitcher({
  workspaceName,
  channels,
  conversations,
  capabilities,
  onSelectPath,
  onClose,
}: QuickSwitcherProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const allItems = useMemo<QuickSwitcherItem[]>(() => {
    const summaryById = new Map(conversations.map((entry) => [entry.id, entry]));
    const items: QuickSwitcherItem[] = [];

    for (const channel of channels) {
      const summary = summaryById.get(channel.id);
      items.push({
        kind: "channel",
        id: `channel:${channel.id}`,
        path: channel.isGeneral ? HOME_PATH : channelPath(channel.slug),
        title: `#${channel.slug}`,
        searchText: `${channel.slug} #${channel.slug} ${channel.visibility} channel`,
        meta: channel.isGeneral
          ? "Default Channel"
          : channel.archivedAt !== null
            ? "Archived Channel"
          : channel.visibility === "private"
            ? "Private Channel"
            : "Public Channel",
        visibility: channel.visibility,
        unreadCount: channel.archivedAt === null ? (summary?.unreadCount ?? 0) : 0,
        unreadMentionCount: summary?.unreadMentionCount ?? 0,
      });
    }

    for (const entry of conversations) {
      if (entry.kind !== "dm" || entry.dm === null) {
        continue;
      }
      const people = directMessagePeople(entry.dm).map(resolveUser);
      const handles = people.map(({ handle }) => `@${handle}`).join(", ");
      const name = directMessageName(people);
      items.push({
        kind: "dm",
        id: `dm:${entry.id}`,
        path: dmConversationPath(entry.id),
        title: name,
        searchText: `${name} ${handles} dm direct message${people.length > 1 ? " group" : ""}`,
        meta: handles,
        people,
        unreadCount: entry.unreadCount,
        unreadMentionCount: entry.unreadMentionCount,
      });
    }

    items.push(
      {
        kind: "action",
        id: "action:search",
        path: SEARCH_PATH,
        title: "Search messages",
        searchText: "search messages find files attachments",
        meta: `Full-text Search (${formatShortcut(["mod", "shift"], "F")})`,
        icon: "search",
      },
      {
        kind: "action",
        id: "action:threads",
        path: THREADS_PATH,
        title: "Threads",
        searchText: "threads replies unread",
        meta: "Threads you take part in",
        icon: "threads",
      },
      {
        kind: "action",
        id: "action:mentions",
        path: MENTIONS_PATH,
        title: "Mentions",
        searchText: "mentions @mentions unread",
        meta: "Direct @mentions",
        icon: "mentions",
      },
      {
        kind: "action",
        id: "action:later",
        path: LATER_PATH,
        title: "Later",
        searchText: "later saved messages list",
        meta: "Messages you saved",
        icon: "later",
      },
      {
        kind: "action",
        id: "action:scheduled",
        path: SCHEDULED_PATH,
        title: "Scheduled",
        searchText: "scheduled messages send later",
        meta: "Messages that wait for their time",
        icon: "scheduled",
      },
      {
        kind: "action",
        id: "action:directory",
        path: CHANNEL_DIRECTORY_PATH,
        title: "Browse channels",
        searchText: "browse channels directory create channel",
        meta: "Discover or create a Channel",
        icon: "directory",
      },
      {
        kind: "action",
        id: "action:new-dm",
        path: DIRECT_MESSAGE_NEW_PATH,
        title: "New direct message",
        searchText: "new direct message dm compose",
        meta: "Start a 1:1 DM",
        icon: "new_dm",
      },
      {
        kind: "action",
        id: "action:custom-emoji",
        path: CUSTOM_EMOJI_PATH,
        title: "Custom emoji",
        searchText: "custom emoji add picture reaction",
        meta: "See, add, and remove them",
        icon: "custom_emoji",
      },
    );

    if (capabilities.manageMembers) {
      items.push({
        kind: "action",
        id: "action:admin-members",
        path: ADMIN_MEMBERS_PATH,
        title: "Administration · Members",
        searchText: "admin administration members roles deactivate reset",
        meta: "Manage Workspace Members",
        icon: "members",
      });
    }
    if (capabilities.manageInvites) {
      items.push({
        kind: "action",
        id: "action:admin-invites",
        path: ADMIN_INVITES_PATH,
        title: "Administration · Invites",
        searchText: "admin administration invites invitations",
        meta: "Manage Workspace Invites",
        icon: "invites",
      });
    }
    if (capabilities.manageWorkspace) {
      items.push({
        kind: "action",
        id: "action:admin-workspace",
        path: ADMIN_WORKSPACE_PATH,
        title: "Administration · Workspace",
        searchText: "admin administration workspace settings rename",
        meta: "Workspace settings",
        icon: "workspace",
      });
    }

    return items;
  }, [channels, conversations, capabilities, resolveUser]);

  const trimmedQuery = query.trim();
  const normalized = trimmedQuery.toLowerCase();
  const filtered = useMemo(() => {
    if (normalized.length === 0) {
      return allItems;
    }
    const tokens = normalized.split(/\s+/).filter(Boolean);
    const matched = allItems.filter((item) => {
      const hay = item.searchText.toLowerCase();
      return tokens.every((token) => hay.includes(token));
    });
    matched.push({
      kind: "action",
      id: "action:search-query",
      path: buildSearchPath(trimmedQuery),
      title: `Search messages for “${trimmedQuery}”`,
      searchText: trimmedQuery,
      meta: "Full-text Search across Channels and DMs",
      icon: "search",
    });
    return matched;
  }, [allItems, normalized, trimmedQuery]);

  const safeActiveIndex = filtered.length === 0 ? -1 : Math.min(activeIndex, filtered.length - 1);
  const activeItem = safeActiveIndex >= 0 ? filtered[safeActiveIndex] : undefined;

  useEffect(() => {
    if (activeItem === undefined) {
      return;
    }
    document.getElementById(`qs-opt-${activeItem.id}`)?.scrollIntoView({ block: "nearest" });
  }, [activeItem]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((current) => (Math.min(current, filtered.length - 1) + 1) % filtered.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex(
          (current) =>
            (Math.min(current, filtered.length - 1) - 1 + filtered.length) % filtered.length,
        );
      }
      return;
    }
    if (event.key === "Enter" && activeItem !== undefined) {
      event.preventDefault();
      onSelectPath(activeItem.path);
    }
  }

  function renderIcon(item: QuickSwitcherItem): React.JSX.Element {
    switch (item.kind) {
      case "channel":
        return item.visibility === "private" ? <LockIcon size={15} /> : <HashIcon size={15} />;
      case "dm":
        return <DirectMessageAvatar people={item.people} size="xs" />;
      case "action":
        switch (item.icon) {
          case "threads":
            return <ReplyThreadIcon size={15} />;
          case "mentions":
            return <AtSignIcon size={15} />;
          case "later":
            return <BookmarkIcon size={15} />;
          case "scheduled":
            return <ClockIcon size={15} />;
          case "search":
            return <SearchIcon size={15} />;
          case "directory":
            return <CompassIcon size={15} />;
          case "new_dm":
            return <ComposeIcon size={15} />;
          case "custom_emoji":
            return <SmilePlusIcon size={15} />;
          case "members":
            return <UsersIcon size={15} />;
          case "invites":
            return <MailIcon size={15} />;
          case "workspace":
            return <SlidersIcon size={15} />;
          default: {
            const _exhaustive: never = item.icon;
            return _exhaustive;
          }
        }
      default: {
        const _exhaustive: never = item;
        return _exhaustive;
      }
    }
  }

  return (
    <div
      className="quick-switcher-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="quick-switcher"
        role="dialog"
        aria-modal="true"
        aria-label="Quick switcher"
        data-testid="quick-switcher"
      >
        <div className="quick-switcher-input-row">
          <SearchIcon size={18} />
          <input
            ref={inputRef}
            type="text"
            className="quick-switcher-input"
            role="combobox"
            aria-label={`Jump to a Channel or DM in ${workspaceName}`}
            aria-expanded={filtered.length > 0}
            aria-controls="quick-switcher-listbox"
            aria-activedescendant={activeItem !== undefined ? `qs-opt-${activeItem.id}` : undefined}
            placeholder={`Jump to a Channel, DM, or page in ${workspaceName}…`}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>

        {filtered.length === 0 ? (
          <p className="quick-switcher-empty" role="status">
            No matching Channels, DMs, or pages.
          </p>
        ) : (
          <ul
            id="quick-switcher-listbox"
            className="quick-switcher-list"
            role="listbox"
            aria-label="Jump destinations"
          >
            {filtered.map((item, index) => {
              const active = index === safeActiveIndex;
              return (
                <li
                  key={item.id}
                  id={`qs-opt-${item.id}`}
                  role="option"
                  aria-selected={active}
                  aria-label={item.kind === "channel" ? `${item.title} ${item.meta}` : undefined}
                  data-testid={
                    item.id === "action:search-query" ? "quick-switcher-search-messages" : undefined
                  }
                  className={`quick-switcher-item${active ? " quick-switcher-item--active" : ""}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelectPath(item.path)}
                >
                  <span className="quick-switcher-icon">{renderIcon(item)}</span>
                  <span className="quick-switcher-copy">
                    <span className="quick-switcher-title">
                      {item.kind === "channel" ? item.title.slice(1) : item.title}
                    </span>
                    <span className="quick-switcher-meta">{item.meta}</span>
                  </span>
                  {item.kind !== "action" && item.unreadMentionCount > 0 ? (
                    <span className="mention-badge">
                      @ {formatUnreadBadgeCount(item.unreadMentionCount)}
                    </span>
                  ) : item.kind !== "action" && item.unreadCount > 0 ? (
                    <span className="unread-badge">
                      {formatUnreadBadgeCount(item.unreadCount)}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        <div className="quick-switcher-footer">
          <span>↑↓ Navigate · Enter Open · Esc Close</span>
          <span>{formatShortcut(["mod"], "K")}</span>
        </div>
      </div>
    </div>
  );
}
