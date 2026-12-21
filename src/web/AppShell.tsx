import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
} from "../shared/api";
import {
  formatUnreadBadgeCount,
  formatUnreadMentionCount,
  formatUnreadMessageCount,
} from "../shared/read-state";
import { AdminInvitesPage } from "./AdminInvitesPage";
import { AdminMembersPage } from "./AdminMembersPage";
import { AdminWorkspacePage } from "./AdminWorkspacePage";
import {
  ApiRequestError,
  leaveChannel,
  markConversationRead,
  signOut,
  updateConversationNotificationPreference,
} from "./api";
import {
  createBrowserAlertController,
  formatDocumentTitle,
} from "./browser-alerts";
import {
  createDefaultBrowserAlertAdapter,
  updateFaviconUnreadIndicator,
} from "./browser-alerts-dom";
import { ChannelDirectoryPage } from "./ChannelDirectoryPage";
import { ChannelPage } from "./ChannelPage";
import { DirectMessagePage } from "./DirectMessagePage";
import {
  AtSignIcon,
  BellOffIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CompassIcon,
  ComposeIcon,
  HashIcon,
  HomeIcon,
  LockIcon,
  LogOutIcon,
  MailIcon,
  MenuIcon,
  MessageSquareIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SearchIcon,
  ShieldIcon,
  SlidersIcon,
  SunIcon,
  UserIcon,
  UsersIcon,
} from "./Icons";
import { MentionsPage } from "./MentionsPage";
import { LeaveChannelConfirm } from "./LeaveChannelConfirm";
import { NewDirectMessagePage } from "./NewDirectMessagePage";
import { ProfileDialog } from "./ProfileDialog";
import { SearchPage } from "./SearchPage";
import { UserAvatar } from "./UserAvatar";
import { QuickSwitcher } from "./QuickSwitcher";
import { usePresence } from "./presence";
import { useRealtime, useWebTransport } from "./realtime";
import { createSidebarSyncStore } from "./sidebar-sync";
import { useUserIdentity } from "./user-identity";
import {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  DM_RECIPIENT_QUERY_PARAM,
  HOME_PATH,
  MENTIONS_PATH,
  SEARCH_PATH,
  buildConversationMessagePath,
  channelPath,
  dmConversationPath,
  handleSpaLinkClick,
  parseAppRoute,
} from "./router";
import { AppMenuActionsProvider, type AppMenuActions } from "./context-menu/app-actions";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { buildChannelMenu } from "./context-menu/menus/channel";
import { buildDirectMessageMenu } from "./context-menu/menus/dm";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useTheme, type ThemePreference } from "./theme";

interface AppShellProps {
  session: AuthSessionResponse;
  /** Current SPA pathname; selects the main surface without a full reload. */
  pathname: string;
  /** Current SPA query string, including a Thread deep-link `?thread=` when present. */
  search: string;
  /** Client-side navigation used by shell links. */
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
  onSessionChange: (session: AuthSessionResponse) => void;
  onSignedOut: () => void;
}

interface AdminNavLink {
  path: string;
  label: string;
  current: boolean;
  icon: "members" | "invites" | "workspace";
}

function formatLastActivityTitle(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function workspaceMonogram(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((segment) => segment.length > 0);
  if (parts.length === 0) {
    return "TC";
  }
  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase();
  }
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function themeLabel(preference: ThemePreference): string {
  switch (preference) {
    case "system":
      return "System";
    case "light":
      return "Light";
    case "dark":
      return "Dark";
    default: {
      const _exhaustive: never = preference;
      return _exhaustive;
    }
  }
}

function ThemeIcon({ preference, size = 16 }: { preference: ThemePreference; size?: number }): React.JSX.Element {
  switch (preference) {
    case "system":
      return <MonitorIcon size={size} />;
    case "light":
      return <SunIcon size={size} />;
    case "dark":
      return <MoonIcon size={size} />;
    default: {
      const _exhaustive: never = preference;
      return _exhaustive;
    }
  }
}

/**
 * Modern Slack 3-column authenticated shell:
 * - Slim aubergine top bar with `⌘K` Quick Switcher trigger and reconnect status.
 * - Far-left icon rail (Workspace monogram, Home, DMs, Mentions, Channels, Admin,
 *   Theme toggle, and bottom-left Account Avatar popover).
 * - Collapsible Workspace sidebar (Workspace `<h1>`, Channels, Direct messages,
 *   and Admin links) that slides over as a drawer on mobile viewports (`<= 760px`).
 * - Rounded main Conversation / view canvas (`<main className="shell-main">`).
 */
/** How long a sidebar menu action error stays on screen before it clears itself. */
const MENU_ERROR_VISIBLE_MS = 5000;

export function AppShell({
  session,
  pathname,
  search,
  onNavigate,
  onSessionChange,
  onSignedOut,
}: AppShellProps): React.JSX.Element {
  const { membership, workspace, generalChannel } = session;
  const { resolveUser } = useUserIdentity();
  const presence = usePresence();
  const user = resolveUser(session.user);
  const realtime = useRealtime();
  const transport = useWebTransport();
  const theme = useTheme();
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";
  const route = parseAppRoute(pathname, search);
  const isMembersView = route.kind === "admin_members" && session.capabilities.manageMembers;
  const isInvitesView = route.kind === "admin_invites" && session.capabilities.manageInvites;
  const isWorkspaceView = route.kind === "admin_workspace" && session.capabilities.manageWorkspace;
  const isAnyAdminView = isMembersView || isInvitesView || isWorkspaceView;
  const isMentionsView = route.kind === "mentions";
  const isSearchView = route.kind === "search";
  const searchQuery = route.kind === "search" ? route.query : "";
  const isDirectoryView = route.kind === "channel_directory";
  const isNewDmView = route.kind === "dm_new";
  const dmConversationId = route.kind === "dm" ? route.conversationId : null;
  const isAnyDmView = isNewDmView || dmConversationId !== null;
  const channelSlug =
    route.kind === "home"
      ? generalChannel.slug
      : route.kind === "channel" || route.kind === "channel_projects"
        ? route.slug
        : null;
  const isProjectsRoute = route.kind === "channel_projects";
  const isNamedChannelRoute = route.kind === "channel" || isProjectsRoute;
  const activeChannelSlug = channelSlug;
  const isHomeSection = route.kind === "home" || isNamedChannelRoute;

  const initialThreadRootId =
    route.kind === "home" || route.kind === "channel" || route.kind === "dm"
      ? route.threadRootId
      : null;
  const targetMessageSequence =
    route.kind === "home" || route.kind === "channel" || route.kind === "dm"
      ? route.messageSequence
      : null;
  const targetReplyMessageId =
    route.kind === "home" || route.kind === "channel" || route.kind === "dm"
      ? route.replyMessageId
      : null;

  const handleThreadRouteChange = useCallback(
    (rootMessageId: string | null): void => {
      const currentPath = `${pathname}${search}`;
      if (rootMessageId === null) {
        onNavigate(
          buildConversationMessagePath(currentPath, {
            sequence: targetMessageSequence,
          }),
          { replace: true },
        );
        return;
      }
      onNavigate(
        buildConversationMessagePath(currentPath, {
          sequence: targetMessageSequence,
          threadRootId: rootMessageId,
        }),
      );
    },
    [onNavigate, pathname, search, targetMessageSequence],
  );

  const handleClearMessageAnchor = useCallback((): void => {
    const currentPath = `${pathname}${search}`;
    onNavigate(
      buildConversationMessagePath(currentPath, {
        threadRootId: initialThreadRootId,
        replyId: targetReplyMessageId,
      }),
      { replace: true },
    );
  }, [initialThreadRootId, onNavigate, pathname, search, targetReplyMessageId]);

  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [channelsExpanded, setChannelsExpanded] = useState(true);
  const [dmsExpanded, setDmsExpanded] = useState(true);
  const [adminExpanded, setAdminExpanded] = useState(true);

  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  const sidebarStore = useMemo(
    () =>
      createSidebarSyncStore({
        transport,
        currentUserId: session.user.id,
        deferConnect: true,
      }),
    [transport],
  );

  useEffect(() => {
    sidebarStore.setCurrentUserId(session.user.id);
  }, [sidebarStore, session.user.id]);

  useEffect(() => {
    sidebarStore.setOnSignedOut(onSignedOut);
  }, [sidebarStore, onSignedOut]);

  const {
    conversations,
    alertUnreadCount,
    error: conversationsError,
  } = useSyncExternalStore(
    sidebarStore.subscribe,
    sidebarStore.getSnapshot,
    sidebarStore.getSnapshot,
  );

  const refreshConversations = useCallback(
    (): Promise<ConversationSummary[] | null> => sidebarStore.refresh(),
    [sidebarStore],
  );

  const handleConversationReadState = useCallback(
    (state: ConversationReadState): void => {
      sidebarStore.applyConversationReadState(state);
    },
    [sidebarStore],
  );

  const handleNotificationPreferenceChange = useCallback(
    (conversationId: string, level: NotificationPreferenceLevel): void => {
      sidebarStore.applyNotificationPreference(conversationId, level);
    },
    [sidebarStore],
  );

  const menuActions = useMemo<AppMenuActions>(
    () => ({
      openDirectMessage: (userId) => {
        const existing = sidebarStore
          .getSnapshot()
          .conversations?.find(
            (conversation) =>
              conversation.kind === "dm" && conversation.dm?.counterpart.id === userId,
          );
        onNavigate(
          existing !== undefined
            ? dmConversationPath(existing.id)
            : `${DIRECT_MESSAGE_NEW_PATH}?${DM_RECIPIENT_QUERY_PARAM}=${encodeURIComponent(userId)}`,
        );
      },
    }),
    [sidebarStore, onNavigate],
  );

  const activeConversationId = useMemo((): string | null => {
    if (dmConversationId !== null) {
      return dmConversationId;
    }
    if (activeChannelSlug !== null) {
      const matched = conversations?.find(
        (entry) => entry.kind === "channel" && entry.channel?.slug === activeChannelSlug,
      );
      if (matched !== undefined) {
        return matched.id;
      }
      if (activeChannelSlug === generalChannel.slug) {
        return generalChannel.id;
      }
    }
    return null;
  }, [activeChannelSlug, conversations, dmConversationId, generalChannel.id, generalChannel.slug]);

  const [menuActionError, setMenuActionError] = useState<string | null>(null);
  /** A private Channel the sidebar menu asked to leave, waiting for the Member to confirm. */
  const [pendingLeave, setPendingLeave] = useState<{ id: string; slug: string } | null>(null);
  const [leavingFromMenu, setLeavingFromMenu] = useState(false);

  // A menu error is a transient note about a gesture the Member has since moved past.
  useEffect(() => {
    if (menuActionError === null) {
      return;
    }
    const timer = window.setTimeout(() => setMenuActionError(null), MENU_ERROR_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [menuActionError]);
  useEffect(() => {
    setMenuActionError(null);
    setPendingLeave(null);
  }, [pathname, search]);

  const runMenuAction = useCallback(
    async (work: () => Promise<void>, fallback: string): Promise<void> => {
      setMenuActionError(null);
      try {
        await work();
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setMenuActionError(error.message);
          return;
        }
        setMenuActionError(fallback);
      }
    },
    [onSignedOut],
  );

  const leaveFromMenu = useCallback(
    (conversationId: string): Promise<void> =>
      runMenuAction(async () => {
        try {
          await leaveChannel(conversationId);
        } catch (error) {
          // The Channel changed under the sidebar (removed, or access lost); show what is true now.
          if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
            await refreshConversations();
          }
          throw error;
        }
        await refreshConversations();
        if (activeConversationId === conversationId) {
          onNavigate(CHANNEL_DIRECTORY_PATH);
        }
      }, "Could not leave the Channel. Please try again."),
    [activeConversationId, onNavigate, refreshConversations, runMenuAction],
  );

  const sidebarMenuTargets = useContextMenuTargets((target) => {
    const row = target.closest<HTMLElement>("li[data-conversation-id]");
    const conversationId = row?.dataset.conversationId;
    const summary = conversations?.find((entry) => entry.id === conversationId);
    if (row === null || conversationId === undefined || summary === undefined) {
      return null;
    }
    const href =
      summary.kind === "channel" && summary.channel !== null
        ? summary.channel.isGeneral
          ? HOME_PATH
          : channelPath(summary.channel.slug)
        : dmConversationPath(summary.id);
    const actions = {
      open: () => navigateAndClose(href),
      markRead: () => {
        void runMenuAction(async () => {
          const result = await markConversationRead(conversationId);
          handleConversationReadState(result.readState);
        }, "Could not mark the conversation as read.");
      },
      setNotificationPreference: (level: NotificationPreferenceLevel) => {
        void runMenuAction(async () => {
          const result = await updateConversationNotificationPreference(conversationId, level);
          handleNotificationPreferenceChange(result.conversationId, result.level);
        }, "Could not update the notification preference.");
      },
      copyLink: () => {
        void copyToClipboard(new URL(href, window.location.origin).toString());
      },
    };
    const common = {
      hasUnread: summary.unreadCount > 0 || summary.unreadMentionCount > 0,
      notificationPreference: summary.notificationPreference,
    };
    if (summary.kind === "dm") {
      return buildDirectMessageMenu({ ...common, actions });
    }
    const channel = summary.channel;
    return buildChannelMenu({
      ...common,
      isMember: channel !== null,
      isGeneral: channel?.isGeneral ?? true,
      actions: {
        ...actions,
        leave: () => {
          if (channel?.visibility === "private") {
            setMenuActionError(null);
            setPendingLeave({ id: conversationId, slug: channel.slug });
            return;
          }
          void leaveFromMenu(conversationId);
        },
      },
    });
  });

  useEffect(() => {
    if (activeConversationId === null) {
      return;
    }
    sidebarStore.clearLiveThreadReplies(activeConversationId);
  }, [sidebarStore, activeConversationId, initialThreadRootId]);

  // A Channel's Projects hide its Messages, so new ones there must still alert.
  const visibleConversationId = isProjectsRoute ? null : activeConversationId;
  const alertRefs = useRef({
    currentUserId: session.user.id,
    activeConversationId: visibleConversationId,
    onNavigate,
  });
  alertRefs.current = {
    currentUserId: session.user.id,
    activeConversationId: visibleConversationId,
    onNavigate,
  };

  const alertController = useMemo(
    () =>
      createBrowserAlertController({
        adapter: createDefaultBrowserAlertAdapter(),
        getCurrentUserId: () => alertRefs.current.currentUserId,
        getActiveConversationId: () => alertRefs.current.activeConversationId,
        getConversations: () => sidebarStore.getSnapshot().conversations,
        onNavigate: (path) => alertRefs.current.onNavigate(path),
      }),
    [sidebarStore],
  );

  // Connect sidebarStore before subscribing alertController so `conversation.updated`
  // and `notification-preference.updated` are folded synchronously into
  // `sidebarStore.getSnapshot().conversations` before `alertController` evaluates
  // any back-to-back `message.created` event.
  useEffect(() => {
    sidebarStore.connect();
    const unsubscribeAlerts = transport.realtime.subscribe((event) => {
      alertController.handleRealtimeEvent(event);
    });
    return () => {
      unsubscribeAlerts();
      sidebarStore.dispose();
    };
  }, [sidebarStore, alertController, transport]);

  // Global Cmd/Ctrl+K Quick Switcher, Cmd/Ctrl+Shift+F Search, and Escape handling.
  useEffect(() => {
    function handleGlobalKeyDown(event: KeyboardEvent): void {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setAccountMenuOpen(false);
        setQuickSwitcherOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setAccountMenuOpen(false);
        setQuickSwitcherOpen(false);
        setMobileNavOpen(false);
        if (pathname === SEARCH_PATH) {
          const input = document.querySelector<HTMLInputElement>('[data-testid="search-query-input"]');
          input?.focus();
          input?.select();
        } else {
          onNavigate(SEARCH_PATH);
        }
        return;
      }
      if (event.key === "Escape") {
        if (accountMenuOpen) {
          setAccountMenuOpen(false);
          accountButtonRef.current?.focus();
        } else if (mobileNavOpen) {
          setMobileNavOpen(false);
        }
      }
    }
    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [accountMenuOpen, mobileNavOpen, onNavigate, pathname]);

  // Close the Account popover when clicking outside.
  useEffect(() => {
    if (!accountMenuOpen) {
      return;
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (
        accountMenuRef.current !== null &&
        !accountMenuRef.current.contains(target) &&
        accountButtonRef.current !== null &&
        !accountButtonRef.current.contains(target)
      ) {
        setAccountMenuOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [accountMenuOpen]);

  // Close mobile drawer automatically on route change.
  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    let title = `${workspace.name} · Confab`;
    if (isMembersView) {
      title = `Members · ${workspace.name} · Confab`;
    } else if (isInvitesView) {
      title = `Invitations · ${workspace.name} · Confab`;
    } else if (isWorkspaceView) {
      title = `Workspace · ${workspace.name} · Confab`;
    } else if (isDirectoryView) {
      title = `Channels · ${workspace.name} · Confab`;
    } else if (isMentionsView) {
      title = `Mentions · ${workspace.name} · Confab`;
    } else if (isSearchView) {
      title = `Search · ${workspace.name} · Confab`;
    } else if (isNewDmView) {
      title = `New message · ${workspace.name} · Confab`;
    } else if (dmConversationId !== null) {
      const rawCounterpart =
        conversations?.find((entry) => entry.kind === "dm" && entry.id === dmConversationId)?.dm
          ?.counterpart ?? null;
      const counterpart = rawCounterpart !== null ? resolveUser(rawCounterpart) : null;
      title =
        counterpart !== null
          ? `Direct message with ${counterpart.displayName} · ${workspace.name} · Confab`
          : `Direct message · ${workspace.name} · Confab`;
    } else if (isNamedChannelRoute && channelSlug !== null) {
      title = `#${channelSlug} · ${workspace.name} · Confab`;
    }
    document.title = formatDocumentTitle(title, alertUnreadCount);
  }, [
    workspace.name,
    isMembersView,
    isInvitesView,
    isWorkspaceView,
    isDirectoryView,
    isMentionsView,
    isSearchView,
    isNewDmView,
    dmConversationId,
    conversations,
    resolveUser,
    channelSlug,
    isNamedChannelRoute,
    alertUnreadCount,
  ]);

  useEffect(() => {
    updateFaviconUnreadIndicator(alertUnreadCount > 0);
  }, [alertUnreadCount]);

  useEffect(() => {
    return () => {
      updateFaviconUnreadIndicator(false);
    };
  }, []);

  async function handleSignOut(): Promise<void> {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    setSignOutError(null);
    setAccountMenuOpen(false);
    try {
      await signOut();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        onSignedOut();
        return;
      }
      setSignOutError(
        error instanceof Error ? error.message : "Could not sign out. Please try again.",
      );
    } finally {
      setSigningOut(false);
    }
  }

  const closeProfile = useCallback((): void => {
    setProfileOpen(false);
    accountButtonRef.current?.focus();
  }, []);

  const adminLinks: AdminNavLink[] = [];
  if (session.capabilities.manageMembers) {
    adminLinks.push({
      path: ADMIN_MEMBERS_PATH,
      label: "Members",
      current: isMembersView,
      icon: "members",
    });
  }
  if (session.capabilities.manageInvites) {
    adminLinks.push({
      path: ADMIN_INVITES_PATH,
      label: "Invites",
      current: isInvitesView,
      icon: "invites",
    });
  }
  if (session.capabilities.manageWorkspace) {
    adminLinks.push({
      path: ADMIN_WORKSPACE_PATH,
      label: "Workspace",
      current: isWorkspaceView,
      icon: "workspace",
    });
  }

  const conversationByChannelId = new Map(
    (conversations ?? []).flatMap((conversation) =>
      conversation.kind === "channel" ? [[conversation.id, conversation] as const] : [],
    ),
  );
  const joinedChannels: ChannelSummary[] =
    conversations !== null
      ? conversations.flatMap((conversation) =>
          conversation.kind === "channel" && conversation.channel !== null
            ? [conversation.channel]
            : [],
        )
      : generalChannel.joined
        ? [generalChannel]
        : [];
  const directMessages = (conversations ?? []).flatMap((conversation) =>
    conversation.kind === "dm" && conversation.dm !== null
      ? [
          {
            id: conversation.id,
            lastActivityAt: conversation.lastActivityAt,
            counterpart: resolveUser(conversation.dm.counterpart),
            unreadCount: conversation.unreadCount,
            unreadMentionCount: conversation.unreadMentionCount,
            notificationPreference: conversation.notificationPreference,
          },
        ]
      : [],
  );
  const totalUnreadMentions = (conversations ?? []).reduce(
    (total, conversation) => total + conversation.unreadMentionCount,
    0,
  );
  const totalUnreadDms = directMessages.reduce(
    (total, entry) => total + (entry.notificationPreference === "muted" ? 0 : entry.unreadCount),
    0,
  );
  const dmRailHref =
    directMessages.length > 0 ? dmConversationPath(directMessages[0]!.id) : DIRECT_MESSAGE_NEW_PATH;
  const adminRailHref = adminLinks[0]?.path ?? ADMIN_MEMBERS_PATH;

  function navigateAndClose(path: string): void {
    setMobileNavOpen(false);
    setQuickSwitcherOpen(false);
    setAccountMenuOpen(false);
    onNavigate(path);
  }

  function handleNavClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    handleSpaLinkClick(event, path, (nextPath) => navigateAndClose(nextPath));
  }

  function renderAdminIcon(icon: AdminNavLink["icon"]): React.JSX.Element {
    switch (icon) {
      case "members":
        return <UsersIcon size={15} />;
      case "invites":
        return <MailIcon size={15} />;
      case "workspace":
        return <SlidersIcon size={15} />;
      default: {
        const _exhaustive: never = icon;
        return _exhaustive;
      }
    }
  }

  const shell = (
    <div className="shell" data-realtime-status={realtime.status}>
      <header className="slack-topbar" role="banner">
        <div className="slack-topbar-left">
          <button
            type="button"
            className="slack-mobile-menu-btn"
            data-testid="mobile-nav-toggle"
            aria-label={mobileNavOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((open) => !open)}
          >
            <MenuIcon size={18} />
          </button>
          <span className="slack-topbar-workspace-mini">{workspace.name}</span>
        </div>

        <button
          type="button"
          className="slack-jump-trigger"
          data-testid="quick-switcher-trigger"
          aria-label={`Jump to a Channel, DM, or page in ${workspace.name}`}
          onClick={() => {
            setAccountMenuOpen(false);
            setQuickSwitcherOpen(true);
          }}
        >
          <span className="slack-jump-trigger-label">
            <SearchIcon size={14} />
            <span>Search {workspace.name}</span>
          </span>
          <kbd className="slack-jump-kbd">⌘K</kbd>
        </button>

        <div className="slack-topbar-right">
          {realtime.status === "reconnecting" ? (
            <span className="realtime-status" role="status" data-testid="realtime-status">
              Reconnecting…
            </span>
          ) : null}
          <a
            className={`slack-search-trigger${isSearchView ? " slack-search-trigger--active" : ""}`}
            href={SEARCH_PATH}
            data-testid="topbar-search-button"
            aria-label="Search messages"
            aria-current={isSearchView ? "page" : undefined}
            title="Search messages (⇧⌘F)"
            onClick={(event) => handleNavClick(event, SEARCH_PATH)}
          >
            <SearchIcon size={14} />
            <span className="slack-search-trigger-text">Search</span>
            <kbd className="slack-jump-kbd slack-search-kbd">⇧⌘F</kbd>
          </a>
        </div>
      </header>

      {signOutError !== null ? (
        <div className="shell-alert alert alert--error" role="alert">
          {signOutError}
        </div>
      ) : null}

      <div className="slack-frame">
        {mobileNavOpen ? (
          <div
            className="slack-drawer-backdrop"
            data-testid="mobile-nav-backdrop"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
        ) : null}

        <div
          className={`slack-nav-cluster${mobileNavOpen ? " slack-nav-cluster--open" : ""}`}
          data-testid="slack-nav-cluster"
        >
          <div className="slack-rail" aria-label="Workspace rail">
            <a
              className="slack-workspace-badge"
              href={HOME_PATH}
              title={workspace.name}
              aria-label={`${workspace.name} home`}
              onClick={(event) => handleNavClick(event, HOME_PATH)}
            >
              {workspaceMonogram(workspace.name)}
            </a>

            <div className="slack-rail-nav">
              <a
                className={`slack-rail-item${isHomeSection ? " slack-rail-item--active" : ""}`}
                href={HOME_PATH}
                onClick={(event) => handleNavClick(event, HOME_PATH)}
              >
                <span className="slack-rail-icon">
                  <HomeIcon size={19} />
                </span>
                <span className="slack-rail-label">Home</span>
              </a>

              <a
                className={`slack-rail-item${isAnyDmView ? " slack-rail-item--active" : ""}`}
                href={dmRailHref}
                onClick={(event) => handleNavClick(event, dmRailHref)}
              >
                <span className="slack-rail-icon">
                  <MessageSquareIcon size={19} />
                  {totalUnreadDms > 0 ? (
                    <span className="slack-rail-badge" aria-hidden="true">
                      {formatUnreadBadgeCount(totalUnreadDms)}
                    </span>
                  ) : null}
                </span>
                <span className="slack-rail-label">DMs</span>
              </a>

              <a
                className={`slack-rail-item${isMentionsView ? " slack-rail-item--active" : ""}`}
                href={MENTIONS_PATH}
                onClick={(event) => handleNavClick(event, MENTIONS_PATH)}
              >
                <span className="slack-rail-icon">
                  <AtSignIcon size={19} />
                  {totalUnreadMentions > 0 ? (
                    <span className="slack-rail-badge" aria-hidden="true">
                      {formatUnreadBadgeCount(totalUnreadMentions)}
                    </span>
                  ) : null}
                </span>
                <span className="slack-rail-label">Mentions</span>
              </a>

              <a
                className={`slack-rail-item${isDirectoryView ? " slack-rail-item--active" : ""}`}
                href={CHANNEL_DIRECTORY_PATH}
                onClick={(event) => handleNavClick(event, CHANNEL_DIRECTORY_PATH)}
              >
                <span className="slack-rail-icon">
                  <CompassIcon size={19} />
                </span>
                <span className="slack-rail-label">Channels</span>
              </a>

              {adminLinks.length > 0 ? (
                <a
                  className={`slack-rail-item${isAnyAdminView ? " slack-rail-item--active" : ""}`}
                  href={adminRailHref}
                  onClick={(event) => handleNavClick(event, adminRailHref)}
                >
                  <span className="slack-rail-icon">
                    <ShieldIcon size={19} />
                  </span>
                  <span className="slack-rail-label">Admin</span>
                </a>
              ) : null}
            </div>

            <div className="slack-rail-spacer" />

            <div className="slack-rail-footer">
              <button
                type="button"
                className="slack-theme-btn"
                data-testid="theme-toggle-button"
                aria-label={`Theme: ${themeLabel(theme.preference)}. Click to switch.`}
                title={`Theme: ${themeLabel(theme.preference)}`}
                onClick={theme.cyclePreference}
              >
                <ThemeIcon preference={theme.preference} size={16} />
              </button>

              <button
                ref={accountButtonRef}
                type="button"
                className="slack-account-trigger"
                data-testid="account-menu-trigger"
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-label={`Account menu for ${user.displayName} (@${user.handle})`}
                title={`${user.displayName} (@${user.handle}) · ${roleLabel}`}
                onClick={() => setAccountMenuOpen((open) => !open)}
              >
                <UserAvatar avatar={user.avatar} size="md" testId="avatar-initials" />
              </button>
            </div>
          </div>

          <aside className="slack-sidebar" aria-label="Workspace sidebar" {...sidebarMenuTargets}>
            <div className="slack-sidebar-header">
              <h1 className="slack-workspace-title" title={workspace.name}>
                {workspace.name}
              </h1>
              <a
                className="slack-compose-btn"
                href={DIRECT_MESSAGE_NEW_PATH}
                aria-label="Compose new direct message"
                title="New direct message"
                onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
              >
                <ComposeIcon size={16} />
              </a>
            </div>

            <div className="slack-sidebar-scroll">
              <nav className="sidebar-section" aria-label="Mentions">
                <ul className="channel-list">
                  <li
                    className={`channel-item mention-nav-item${isMentionsView ? " channel-item--active" : ""}`}
                  >
                    <a
                      className="channel-link"
                      href={MENTIONS_PATH}
                      aria-current={isMentionsView ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, MENTIONS_PATH)}
                    >
                      <span className="channel-link-icon">
                        <AtSignIcon size={15} />
                      </span>
                      <span className="channel-link-label">Mentions</span>
                    </a>
                    {totalUnreadMentions > 0 ? (
                      <span
                        className="mention-badge mention-nav-badge"
                        data-testid="mentions-nav-badge"
                        data-unread-mention-count={totalUnreadMentions}
                        aria-label={formatUnreadMentionCount(totalUnreadMentions)}
                        title={formatUnreadMentionCount(totalUnreadMentions)}
                      >
                        @ {formatUnreadBadgeCount(totalUnreadMentions)}
                      </span>
                    ) : null}
                  </li>
                </ul>
              </nav>

              <nav className="sidebar-section" aria-label="Channels">
                <div className="sidebar-section-header">
                  <h2 className="sidebar-heading">
                    <button
                      type="button"
                      className="sidebar-section-toggle"
                      aria-expanded={channelsExpanded}
                      onClick={() => setChannelsExpanded((open) => !open)}
                    >
                      {channelsExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                      <span>Channels</span>
                    </button>
                  </h2>
                  <a
                    className="sidebar-section-action"
                    href={CHANNEL_DIRECTORY_PATH}
                    aria-label="Browse or create Channels"
                    title="Browse or create Channels"
                    onClick={(event) => handleNavClick(event, CHANNEL_DIRECTORY_PATH)}
                  >
                    <PlusIcon size={15} />
                  </a>
                </div>

                {channelsExpanded ? (
                  <>
                    <ul className="channel-list">
                      {joinedChannels.map((channel) => {
                        const href = channel.isGeneral ? HOME_PATH : channelPath(channel.slug);
                        const current = activeChannelSlug === channel.slug;
                        const summary = conversationByChannelId.get(channel.id) ?? null;
                        const lastActivityAt = summary?.lastActivityAt ?? null;
                        const unreadCount = summary?.unreadCount ?? 0;
                        const unreadMentionCount = summary?.unreadMentionCount ?? 0;
                        const notificationPreference =
                          summary?.notificationPreference ?? "mentions";
                        const isMuted = notificationPreference === "muted";
                        const showRegularUnread = !isMuted && unreadCount > 0;
                        const activityTitle =
                          lastActivityAt !== null
                            ? `#${channel.slug} · Last activity: ${formatLastActivityTitle(lastActivityAt)}`
                            : `#${channel.slug}`;
                        return (
                          <li
                            className={`channel-item${showRegularUnread ? " channel-item--unread" : ""}${isMuted ? " is-muted" : ""}${current ? " channel-item--active" : ""}`}
                            key={channel.id}
                            data-conversation-id={channel.id}
                            data-conversation-kind="channel"
                            data-notification-preference={notificationPreference}
                          >
                            <a
                              className="channel-link"
                              href={href}
                              title={activityTitle}
                              aria-label={`#${channel.slug}`}
                              aria-current={current ? "page" : undefined}
                              onClick={(event) => handleNavClick(event, href)}
                            >
                              <span className="channel-link-icon">
                                {channel.visibility === "private" ? (
                                  <LockIcon size={14} />
                                ) : (
                                  <HashIcon size={15} />
                                )}
                              </span>
                              <span className="channel-link-label">{channel.slug}</span>
                              {isMuted ? (
                                <span
                                  className="sidebar-muted-icon"
                                  aria-label="Muted"
                                  title="Muted"
                                >
                                  <BellOffIcon size={12} />
                                </span>
                              ) : null}
                            </a>
                            {showRegularUnread || unreadMentionCount > 0 ? (
                              <span className="sidebar-badges">
                                {unreadMentionCount > 0 ? (
                                  <span
                                    className={`mention-badge${isMuted ? " mention-badge--muted" : ""}`}
                                    data-testid="conversation-mention-badge"
                                    data-unread-mention-count={unreadMentionCount}
                                    aria-label={formatUnreadMentionCount(unreadMentionCount)}
                                    title={formatUnreadMentionCount(unreadMentionCount)}
                                  >
                                    @ {formatUnreadBadgeCount(unreadMentionCount)}
                                  </span>
                                ) : null}
                                {showRegularUnread ? (
                                  <span
                                    className="unread-badge"
                                    data-testid="conversation-unread-badge"
                                    data-unread-count={unreadCount}
                                    aria-label={formatUnreadMessageCount(unreadCount)}
                                  >
                                    {formatUnreadBadgeCount(unreadCount)}
                                  </span>
                                ) : null}
                              </span>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                    {pendingLeave !== null ? (
                      <LeaveChannelConfirm
                        slug={pendingLeave.slug}
                        leaving={leavingFromMenu}
                        onConfirm={() => {
                          const { id } = pendingLeave;
                          setLeavingFromMenu(true);
                          void leaveFromMenu(id).finally(() => {
                            setLeavingFromMenu(false);
                            setPendingLeave(null);
                          });
                        }}
                        onCancel={() => setPendingLeave(null)}
                      />
                    ) : null}
                    {menuActionError !== null ? (
                      <p className="sidebar-error-text" role="alert" data-testid="sidebar-menu-error">
                        {menuActionError}
                      </p>
                    ) : null}
                    {conversationsError !== null ? (
                      <div className="sidebar-error">
                        <p className="sidebar-error-text" role="alert">
                          {conversationsError}
                        </p>
                        <button
                          className="button button--ghost"
                          type="button"
                          onClick={() => {
                            void refreshConversations();
                          }}
                        >
                          Retry
                        </button>
                      </div>
                    ) : conversations === null ? (
                      <p className="sidebar-loading" role="status">
                        Loading Channels…
                      </p>
                    ) : null}
                    <a
                      className="sidebar-sublink"
                      href={CHANNEL_DIRECTORY_PATH}
                      aria-current={isDirectoryView ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, CHANNEL_DIRECTORY_PATH)}
                    >
                      <span className="sidebar-sublink-plus" aria-hidden="true">
                        <PlusIcon size={12} />
                      </span>
                      <span>Browse channels</span>
                    </a>
                  </>
                ) : null}
              </nav>

              <nav className="sidebar-section" aria-label="Direct messages">
                <div className="sidebar-section-header">
                  <h2 className="sidebar-heading">
                    <button
                      type="button"
                      className="sidebar-section-toggle"
                      aria-expanded={dmsExpanded}
                      onClick={() => setDmsExpanded((open) => !open)}
                    >
                      {dmsExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                      <span>Direct messages</span>
                    </button>
                  </h2>
                  <a
                    className="sidebar-section-action"
                    href={DIRECT_MESSAGE_NEW_PATH}
                    aria-label="Start a new direct message"
                    title="New message"
                    onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
                  >
                    <PlusIcon size={15} />
                  </a>
                </div>

                {dmsExpanded ? (
                  <>
                    {directMessages.length > 0 ? (
                      <ul className="channel-list dm-list">
                        {directMessages.map((entry) => {
                          const href = dmConversationPath(entry.id);
                          const current = dmConversationId === entry.id;
                          const isMuted = entry.notificationPreference === "muted";
                          const showRegularUnread = !isMuted && entry.unreadCount > 0;
                          const dmTitle =
                            entry.lastActivityAt !== null
                              ? `${entry.counterpart.displayName} (@${entry.counterpart.handle}) · Last activity: ${formatLastActivityTitle(entry.lastActivityAt)}`
                              : `${entry.counterpart.displayName} (@${entry.counterpart.handle})`;
                          return (
                            <li
                              className={`dm-item${showRegularUnread ? " dm-item--unread" : ""}${isMuted ? " is-muted" : ""}${current ? " channel-item--active" : ""}`}
                              key={entry.id}
                              data-conversation-id={entry.id}
                              data-conversation-kind="dm"
                              data-notification-preference={entry.notificationPreference}
                            >
                              <a
                                className="channel-link dm-link"
                                href={href}
                                title={dmTitle}
                                aria-current={current ? "page" : undefined}
                                onClick={(event) => handleNavClick(event, href)}
                              >
                                <UserAvatar
                                  avatar={entry.counterpart.avatar}
                                  size="xs"
                                  presence={presence.statusOf(entry.counterpart.id)}
                                />
                                <span className="channel-link-label">
                                  {entry.counterpart.displayName}
                                </span>
                                {isMuted ? (
                                  <span
                                    className="sidebar-muted-icon"
                                    aria-label="Muted"
                                    title="Muted"
                                  >
                                    <BellOffIcon size={12} />
                                  </span>
                                ) : null}
                              </a>
                              {showRegularUnread || entry.unreadMentionCount > 0 ? (
                                <span className="sidebar-badges">
                                  {entry.unreadMentionCount > 0 ? (
                                    <span
                                      className={`mention-badge${isMuted ? " mention-badge--muted" : ""}`}
                                      data-testid="conversation-mention-badge"
                                      data-unread-mention-count={entry.unreadMentionCount}
                                      aria-label={formatUnreadMentionCount(
                                        entry.unreadMentionCount,
                                      )}
                                      title={formatUnreadMentionCount(entry.unreadMentionCount)}
                                    >
                                      @ {formatUnreadBadgeCount(entry.unreadMentionCount)}
                                    </span>
                                  ) : null}
                                  {showRegularUnread ? (
                                    <span
                                      className="unread-badge"
                                      data-testid="conversation-unread-badge"
                                      data-unread-count={entry.unreadCount}
                                      aria-label={formatUnreadMessageCount(entry.unreadCount)}
                                    >
                                      {formatUnreadBadgeCount(entry.unreadCount)}
                                    </span>
                                  ) : null}
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : conversations !== null ? (
                      <p className="sidebar-empty">No direct messages yet.</p>
                    ) : null}
                    <a
                      className="sidebar-sublink"
                      href={DIRECT_MESSAGE_NEW_PATH}
                      aria-current={isNewDmView ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
                    >
                      <span className="sidebar-sublink-plus" aria-hidden="true">
                        <PlusIcon size={12} />
                      </span>
                      <span>New message</span>
                    </a>
                  </>
                ) : null}
              </nav>

              {adminLinks.length > 0 ? (
                <nav className="sidebar-section" aria-label="Administration">
                  <div className="sidebar-section-header">
                    <h2 className="sidebar-heading">
                      <button
                        type="button"
                        className="sidebar-section-toggle"
                        aria-expanded={adminExpanded}
                        onClick={() => setAdminExpanded((open) => !open)}
                      >
                        {adminExpanded ? (
                          <ChevronDownIcon size={13} />
                        ) : (
                          <ChevronRightIcon size={13} />
                        )}
                        <span>Administration</span>
                      </button>
                    </h2>
                  </div>
                  {adminExpanded ? (
                    <ul className="channel-list">
                      {adminLinks.map((link) => (
                        <li
                          className={`channel-item${link.current ? " channel-item--active" : ""}`}
                          key={link.path}
                        >
                          <a
                            className="channel-link"
                            href={link.path}
                            aria-current={link.current ? "page" : undefined}
                            onClick={(event) => handleNavClick(event, link.path)}
                          >
                            <span className="channel-link-icon">{renderAdminIcon(link.icon)}</span>
                            <span className="channel-link-label">{link.label}</span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </nav>
              ) : null}
            </div>
          </aside>
        </div>

        <main className="shell-main">
          {isMembersView ? (
            <AdminMembersPage
              session={session}
              onSessionChange={onSessionChange}
              onSignedOut={onSignedOut}
              onNavigate={onNavigate}
            />
          ) : isInvitesView ? (
            <AdminInvitesPage session={session} onSignedOut={onSignedOut} />
          ) : isWorkspaceView ? (
            <AdminWorkspacePage
              session={session}
              onSessionChange={onSessionChange}
              onSignedOut={onSignedOut}
            />
          ) : isDirectoryView ? (
            <ChannelDirectoryPage
              session={session}
              onRefreshConversations={refreshConversations}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : isMentionsView ? (
            <MentionsPage
              session={session}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : isSearchView ? (
            <SearchPage
              session={session}
              initialQuery={searchQuery}
              joinedChannels={joinedChannels}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : isNewDmView ? (
            <NewDirectMessagePage
              session={session}
              preselectedUserId={new URLSearchParams(search).get(DM_RECIPIENT_QUERY_PARAM)}
              onRefreshConversations={refreshConversations}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : dmConversationId !== null ? (
            <DirectMessagePage
              key={dmConversationId}
              session={session}
              conversationId={dmConversationId}
              conversations={conversations}
              conversationsError={conversationsError}
              onRefreshConversations={refreshConversations}
              onConversationReadState={handleConversationReadState}
              onNotificationPreferenceChange={handleNotificationPreferenceChange}
              initialThreadRootId={initialThreadRootId}
              targetMessageSequence={targetMessageSequence}
              targetReplyMessageId={targetReplyMessageId}
              onClearMessageAnchor={handleClearMessageAnchor}
              onThreadRouteChange={handleThreadRouteChange}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : (
            <ChannelPage
              key={channelSlug ?? generalChannel.slug}
              session={session}
              slug={channelSlug ?? generalChannel.slug}
              projectsRoute={route.kind === "channel_projects" ? route : null}
              conversations={conversations}
              conversationsError={conversationsError}
              onRefreshConversations={refreshConversations}
              onConversationReadState={handleConversationReadState}
              onNotificationPreferenceChange={handleNotificationPreferenceChange}
              initialThreadRootId={initialThreadRootId}
              targetMessageSequence={targetMessageSequence}
              targetReplyMessageId={targetReplyMessageId}
              onClearMessageAnchor={handleClearMessageAnchor}
              onThreadRouteChange={handleThreadRouteChange}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          )}
        </main>
      </div>

      {accountMenuOpen ? (
        <div
          ref={accountMenuRef}
          className="slack-account-popover"
          role="menu"
          aria-label="Account menu"
          data-testid="account-menu"
        >
          <div className="slack-account-card">
            <UserAvatar avatar={user.avatar} size="md" />
            <div className="slack-account-copy">
              <div className="slack-account-name-row">
                <span className="slack-account-name">{user.displayName}</span>
                <span className="role-badge">{roleLabel}</span>
              </div>
              <span className="slack-account-handle">@{user.handle}</span>
            </div>
          </div>

          <div className="slack-account-divider" />

          <div className="slack-account-theme">
            <span className="slack-account-theme-label">Theme</span>
            <div className="slack-theme-segmented" role="group" aria-label="Theme preference">
              {(["system", "light", "dark"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`slack-theme-option${theme.preference === option ? " slack-theme-option--active" : ""}`}
                  aria-pressed={theme.preference === option}
                  onClick={() => theme.setPreference(option)}
                >
                  <ThemeIcon preference={option} size={13} />
                  <span>{themeLabel(option)}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="slack-account-divider" />

          <button
            type="button"
            role="menuitem"
            className="slack-account-menu-btn"
            onClick={() => {
              setAccountMenuOpen(false);
              setProfileOpen(true);
            }}
          >
            <UserIcon size={15} />
            <span>Profile &amp; password</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="slack-account-menu-btn slack-account-menu-btn--danger"
            disabled={signingOut}
            onClick={() => {
              void handleSignOut();
            }}
          >
            <LogOutIcon size={15} />
            <span>{signingOut ? "Signing out…" : "Sign out"}</span>
          </button>
        </div>
      ) : null}

      {quickSwitcherOpen ? (
        <QuickSwitcher
          workspaceName={workspace.name}
          channels={joinedChannels}
          conversations={conversations ?? []}
          capabilities={{
            manageMembers: session.capabilities.manageMembers,
            manageInvites: session.capabilities.manageInvites,
            manageWorkspace: session.capabilities.manageWorkspace,
          }}
          onSelectPath={navigateAndClose}
          onClose={() => setQuickSwitcherOpen(false)}
        />
      ) : null}

      {profileOpen ? (
        <ProfileDialog
          session={session}
          alertController={alertController}
          onSessionChange={onSessionChange}
          onSignedOut={onSignedOut}
          onClose={closeProfile}
        />
      ) : null}
    </div>
  );

  return <AppMenuActionsProvider value={menuActions}>{shell}</AppMenuActionsProvider>;
}
