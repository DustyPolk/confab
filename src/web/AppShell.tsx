import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
} from "../shared/api";
import type { RealtimeEvent } from "../shared/realtime";
import {
  formatUnreadBadgeCount,
  formatUnreadMentionCount,
  formatUnreadMessageCount,
} from "../shared/read-state";
import { buildConversationThreadPath, parseThreadRootQuery } from "../shared/threads";
import { AdminInvitesPage } from "./AdminInvitesPage";
import { AdminMembersPage } from "./AdminMembersPage";
import { AdminWorkspacePage } from "./AdminWorkspacePage";
import { ApiRequestError, fetchConversations, signOut } from "./api";
import { ChannelDirectoryPage } from "./ChannelDirectoryPage";
import { ChannelPage } from "./ChannelPage";
import {
  applyConversationReadStateToSummaries,
  applyMessageActivity,
  applySidebarEvent,
  replaySidebarEvents,
  type SidebarRealtimeEvent,
} from "./conversation-state";
import { DirectMessagePage } from "./DirectMessagePage";
import { MentionsPage } from "./MentionsPage";
import { NewDirectMessagePage } from "./NewDirectMessagePage";
import { ProfileDialog } from "./ProfileDialog";
import { useRealtime } from "./realtime";
import {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  HOME_PATH,
  MENTIONS_PATH,
  channelPath,
  dmConversationPath,
  parseChannelPath,
  parseDirectMessagePath,
} from "./router";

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
}

function formatLastActivityLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatLastActivityTitle(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/**
 * Authenticated application shell: Workspace header, signed-in identity with
 * derived Avatar, and the sidebar containing the Member's joined Channels
 * (from `GET /api/conversations`, `#general` first), a link to the public
 * Channel directory, the Member's existing DMs with a New message affordance,
 * and (for Admins only) the Administration links to Members, Invites, and
 * Workspace settings. Each Admin route is capability-gated here and in
 * App.tsx; the API remains the authority. Sidebar Channel and DM entries show
 * last-activity metadata from `GET /api/conversations` and are refreshed by
 * the shared Conversation timeline after a successful send.
 */
export function AppShell({
  session,
  pathname,
  search,
  onNavigate,
  onSessionChange,
  onSignedOut,
}: AppShellProps): React.JSX.Element {
  const { user, membership, workspace, generalChannel } = session;
  const realtime = useRealtime();
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";
  const isMembersView = pathname === ADMIN_MEMBERS_PATH && session.capabilities.manageMembers;
  const isInvitesView = pathname === ADMIN_INVITES_PATH && session.capabilities.manageInvites;
  const isWorkspaceView =
    pathname === ADMIN_WORKSPACE_PATH && session.capabilities.manageWorkspace;
  const isAdminView = isMembersView || isInvitesView || isWorkspaceView;
  const isMentionsView = pathname === MENTIONS_PATH;
  const dmRoute = parseDirectMessagePath(pathname);
  const dmConversationId = dmRoute?.kind === "conversation" ? dmRoute.conversationId : null;
  const isNewDmView = dmRoute?.kind === "new";
  const channelSlug = pathname === HOME_PATH ? generalChannel.slug : parseChannelPath(pathname);
  const isDirectoryView = pathname === CHANNEL_DIRECTORY_PATH;
  const activeChannelSlug =
    isAdminView || isMentionsView || dmRoute !== null ? null : channelSlug;
  // A `?thread=<rootMessageId>` query on a Channel or DM route deep-links the
  // Conversation with that Thread panel open (used by Reply Mention links and
  // direct/fresh loads).
  const initialThreadRootId = parseThreadRootQuery(search);
  // Keeps the `?thread=` query in step with the open Thread: opening a Thread
  // navigates to a shareable/reloadable deep link, and closing it clears the
  // query so a reload does not reopen the closed Thread. Browser Back/Forward
  // then restore the open Thread context through the router.
  const handleThreadRouteChange = useCallback(
    (rootMessageId: string | null): void => {
      if (rootMessageId === null) {
        onNavigate(pathname, { replace: true });
        return;
      }
      onNavigate(buildConversationThreadPath(pathname, rootMessageId));
    },
    [onNavigate, pathname],
  );

  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [conversationsError, setConversationsError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const conversationRequestSeq = useRef(0);
  const conversationRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conversationsRef = useRef<ConversationSummary[] | null>(null);
  const sidebarEventSeq = useRef(0);
  const sidebarEvents = useRef<Array<{ seq: number; event: SidebarRealtimeEvent }>>([]);

  const commitConversations = useCallback((next: ConversationSummary[] | null): void => {
    conversationsRef.current = next;
    setConversations(next);
  }, []);

  const recordSidebarEvent = useCallback((event: SidebarRealtimeEvent): void => {
    sidebarEventSeq.current += 1;
    sidebarEvents.current.push({ seq: sidebarEventSeq.current, event });
    // Bound the replay buffer; it only needs events that can overlap an in-flight fetch.
    if (sidebarEvents.current.length > 500) {
      sidebarEvents.current.splice(0, sidebarEvents.current.length - 500);
    }
  }, []);

  const loadConversations = useCallback(
    async (signal?: AbortSignal): Promise<ConversationSummary[] | null> => {
      // Latest request wins between fetches, and events applied while this fetch
      // was in flight are replayed on top of the server response so neither a
      // stale response nor a missed live update can overwrite newer sidebar state.
      const requestSeq = ++conversationRequestSeq.current;
      const eventCursor = sidebarEventSeq.current;
      try {
        const result = await fetchConversations(signal);
        if (signal?.aborted === true) {
          return null;
        }
        if (requestSeq !== conversationRequestSeq.current) {
          return result.conversations;
        }
        const queued = sidebarEvents.current
          .filter((entry) => entry.seq > eventCursor)
          .map((entry) => entry.event);
        commitConversations(replaySidebarEvents(result.conversations, queued));
        setConversationsError(null);
        return result.conversations;
      } catch (error) {
        if (signal?.aborted === true) {
          return null;
        }
        if (requestSeq !== conversationRequestSeq.current) {
          return null;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return null;
          }
          setConversationsError(error.message);
          return null;
        }
        setConversationsError("Could not load Channels. Please try again.");
        return null;
      }
    },
    [commitConversations, onSignedOut],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadConversations(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadConversations]);

  const refreshConversations = useCallback(
    (): Promise<ConversationSummary[] | null> => loadConversations(),
    [loadConversations],
  );

  const scheduleConversationsRefresh = useCallback((): void => {
    if (conversationRefreshTimer.current !== null) {
      return;
    }
    conversationRefreshTimer.current = setTimeout(() => {
      conversationRefreshTimer.current = null;
      void refreshConversations();
    }, 20);
  }, [refreshConversations]);

  /**
   * Applies the acting Member's updated Conversation read state to the sidebar.
   * Used both by read responses from the active timeline (immediate badge clear
   * even while the realtime socket is still connecting) and by
   * `read-state.updated` events from this or another tab. An unmatched
   * Conversation falls back to a Conversations refresh.
   */
  const handleConversationReadState = useCallback(
    (state: ConversationReadState): void => {
      const current = conversationsRef.current;
      if (current === null) {
        scheduleConversationsRefresh();
        return;
      }
      const update = applyConversationReadStateToSummaries(current, state);
      commitConversations(update.conversations);
      if (!update.matched) {
        scheduleConversationsRefresh();
      }
    },
    [commitConversations, scheduleConversationsRefresh],
  );

  // Live updates apply the server's per-User Conversation summary directly:
  // conversation.updated adds new DMs, adds Channels the Member joined or was
  // added to, and drops removed Conversations; message.created advances
  // lastActivityAt (reordering active DMs). Edits and Tombstones never change
  // sidebar activity or ordering, so message.updated/message.deleted are
  // reconciled in place by the active timeline and Thread panel instead. An
  // unloaded sidebar or an event for
  // a Conversation not yet in state falls back to `GET /api/conversations`.
  // Reconnect and own actions also refresh Conversations over HTTP.
  const applyRealtimeEvent = useCallback(
    (event: RealtimeEvent): void => {
      if (event.type === "conversation.updated") {
        const current = conversationsRef.current;
        if (current === null) {
          scheduleConversationsRefresh();
          return;
        }
        recordSidebarEvent(event);
        commitConversations(applySidebarEvent(current, event));
        setConversationsError(null);
        return;
      }
      if (event.type === "message.created") {
        // Replies never change sidebar last activity; root Thread metadata and
        // Thread panels are updated by the active timeline/Thread panel instead.
        if (event.payload.rootMessageId !== null) {
          return;
        }
        const current = conversationsRef.current;
        if (current === null) {
          scheduleConversationsRefresh();
          return;
        }
        const update = applyMessageActivity(current, event.payload);
        if (!update.matched) {
          scheduleConversationsRefresh();
          return;
        }
        recordSidebarEvent(event);
        commitConversations(update.conversations);
        return;
      }
      if (event.type === "read-state.updated") {
        const readState = event.payload.conversationReadState;
        if (readState === null) {
          // Thread-only read state is owned by the timeline/Thread panel.
          return;
        }
        const current = conversationsRef.current;
        if (current === null) {
          scheduleConversationsRefresh();
          return;
        }
        recordSidebarEvent(event);
        const update = applyConversationReadStateToSummaries(current, readState);
        commitConversations(update.conversations);
        if (!update.matched) {
          scheduleConversationsRefresh();
        }
        return;
      }
      if (event.type === "message.updated" || event.type === "message.deleted") {
        // Edits and Tombstones leave lastActivityAt and sidebar ordering
        // unchanged; the active timeline/Thread panel updates them in place.
        return;
      }
    },
    [commitConversations, recordSidebarEvent, scheduleConversationsRefresh],
  );

  const { subscribe: subscribeRealtime } = realtime;
  useEffect(() => {
    return subscribeRealtime(applyRealtimeEvent);
  }, [applyRealtimeEvent, subscribeRealtime]);

  useEffect(() => {
    return () => {
      if (conversationRefreshTimer.current !== null) {
        clearTimeout(conversationRefreshTimer.current);
        conversationRefreshTimer.current = null;
      }
    };
  }, []);

  // After a realtime reconnect the provider has already re-fetched auth state;
  // re-fetch Conversation summaries here, while active timelines re-fetch their
  // own history via `reconnectCount` (and later Threads/Mentions views will too).
  const lastReconnectCount = useRef(realtime.reconnectCount);
  useEffect(() => {
    if (realtime.reconnectCount === lastReconnectCount.current) {
      return;
    }
    lastReconnectCount.current = realtime.reconnectCount;
    void refreshConversations();
  }, [realtime.reconnectCount, refreshConversations]);

  useEffect(() => {
    let title = `${workspace.name} · Team Chat`;
    if (isMembersView) {
      title = `Members · ${workspace.name} · Team Chat`;
    } else if (isInvitesView) {
      title = `Invitations · ${workspace.name} · Team Chat`;
    } else if (isWorkspaceView) {
      title = `Workspace · ${workspace.name} · Team Chat`;
    } else if (isDirectoryView) {
      title = `Channels · ${workspace.name} · Team Chat`;
    } else if (isMentionsView) {
      title = `Mentions · ${workspace.name} · Team Chat`;
    } else if (isNewDmView) {
      title = `New message · ${workspace.name} · Team Chat`;
    } else if (dmConversationId !== null) {
      const counterpart =
        conversations?.find((entry) => entry.kind === "dm" && entry.id === dmConversationId)?.dm
          ?.counterpart ?? null;
      title =
        counterpart !== null
          ? `Direct message with ${counterpart.displayName} · ${workspace.name} · Team Chat`
          : `Direct message · ${workspace.name} · Team Chat`;
    } else if (channelSlug !== null && pathname !== HOME_PATH) {
      title = `#${channelSlug} · ${workspace.name} · Team Chat`;
    }
    document.title = title;
  }, [
    workspace.name,
    isMembersView,
    isInvitesView,
    isWorkspaceView,
    isDirectoryView,
    isMentionsView,
    isNewDmView,
    dmConversationId,
    conversations,
    channelSlug,
    pathname,
  ]);

  async function handleSignOut(): Promise<void> {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        // The session was already gone; return to sign-in as signed out.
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
    profileButtonRef.current?.focus();
  }, []);

  const adminLinks: AdminNavLink[] = [];
  if (session.capabilities.manageMembers) {
    adminLinks.push({ path: ADMIN_MEMBERS_PATH, label: "Members", current: isMembersView });
  }
  if (session.capabilities.manageInvites) {
    adminLinks.push({ path: ADMIN_INVITES_PATH, label: "Invites", current: isInvitesView });
  }
  if (session.capabilities.manageWorkspace) {
    adminLinks.push({ path: ADMIN_WORKSPACE_PATH, label: "Workspace", current: isWorkspaceView });
  }

  // Show #general immediately from the session while joined Channels load, then
  // replace the list with the authoritative Conversation summaries.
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
            counterpart: conversation.dm.counterpart,
            unreadCount: conversation.unreadCount,
            unreadMentionCount: conversation.unreadMentionCount,
          },
        ]
      : [],
  );
  // Total unread direct Mentions across every Conversation in the sidebar, used
  // for the Mentions navigation indicator. It updates live because sidebar
  // Conversation summaries carry each Member's own `unreadMentionCount` and the
  // shared reducer applies `read-state.updated` updates to them.
  const totalUnreadMentions = (conversations ?? []).reduce(
    (total, conversation) => total + conversation.unreadMentionCount,
    0,
  );

  function handleNavClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return;
    }
    event.preventDefault();
    onNavigate(path);
  }

  return (
    <div className="shell" data-realtime-status={realtime.status}>
      <header className="shell-header" role="banner">
        <div className="shell-brand">
          <span className="brand-mark brand-mark--small" aria-hidden="true">
            <svg viewBox="0 0 32 32" role="presentation" focusable="false">
              <path
                d="M6 8.5A3.5 3.5 0 0 1 9.5 5h13A3.5 3.5 0 0 1 26 8.5v9a3.5 3.5 0 0 1-3.5 3.5H15l-6.2 4.7a.75.75 0 0 1-1.2-.6V21.2A3.5 3.5 0 0 1 6 17.5v-9Z"
                fill="currentColor"
              />
            </svg>
          </span>
          <div className="shell-brand-copy">
            <span className="shell-eyebrow">Team Chat</span>
            <h1>{workspace.name}</h1>
          </div>
        </div>

        <div className="shell-actions">
          {realtime.status === "reconnecting" ? (
            <span className="realtime-status" role="status" data-testid="realtime-status">
              Reconnecting…
            </span>
          ) : null}
          <button
            ref={profileButtonRef}
            type="button"
            className="user-chip user-chip--button"
            onClick={() => setProfileOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={profileOpen}
            aria-label={`Open profile for ${user.displayName} (@${user.handle})`}
          >
            <span
              className="avatar"
              data-testid="avatar-initials"
              style={{ backgroundColor: user.avatar.color }}
              aria-hidden="true"
            >
              {user.avatar.initials}
            </span>
            <span className="user-chip-copy">
              <span className="user-chip-name">{user.displayName}</span>
              <span className="user-chip-handle">@{user.handle}</span>
            </span>
            <span className="role-badge">{roleLabel}</span>
          </button>
          <button
            className="button button--ghost"
            type="button"
            onClick={() => {
              void handleSignOut();
            }}
            disabled={signingOut}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </header>

      {signOutError !== null ? (
        <div className="shell-alert alert alert--error" role="alert">
          {signOutError}
        </div>
      ) : null}

      <div className="shell-body">
        <aside className="sidebar">
          <nav className="sidebar-section" aria-label="Mentions">
            <h2 className="sidebar-heading">Mentions</h2>
            <ul className="channel-list">
              <li className="channel-item mention-nav-item">
                <a
                  className="channel-link"
                  href={MENTIONS_PATH}
                  aria-current={isMentionsView ? "page" : undefined}
                  onClick={(event) => handleNavClick(event, MENTIONS_PATH)}
                >
                  Mentions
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
            <h2 className="sidebar-heading">Channels</h2>
            <ul className="channel-list">
              {joinedChannels.map((channel) => {
                const href = channel.isGeneral ? HOME_PATH : channelPath(channel.slug);
                const current = activeChannelSlug === channel.slug;
                const summary = conversationByChannelId.get(channel.id) ?? null;
                const lastActivityAt = summary?.lastActivityAt ?? null;
                const unreadCount = summary?.unreadCount ?? 0;
                const unreadMentionCount = summary?.unreadMentionCount ?? 0;
                return (
                  <li
                    className={`channel-item${unreadCount > 0 ? " channel-item--unread" : ""}`}
                    key={channel.id}
                    data-conversation-id={channel.id}
                  >
                    <a
                      className="channel-link"
                      href={href}
                      aria-current={current ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, href)}
                    >
                      #{channel.slug}
                    </a>
                    {unreadCount > 0 ? (
                      <span
                        className="unread-badge"
                        data-testid="conversation-unread-badge"
                        data-unread-count={unreadCount}
                        aria-label={formatUnreadMessageCount(unreadCount)}
                      >
                        {formatUnreadBadgeCount(unreadCount)}
                      </span>
                    ) : null}
                    {unreadMentionCount > 0 ? (
                      <span
                        className="mention-badge"
                        data-testid="conversation-mention-badge"
                        data-unread-mention-count={unreadMentionCount}
                        aria-label={formatUnreadMentionCount(unreadMentionCount)}
                        title={formatUnreadMentionCount(unreadMentionCount)}
                      >
                        @ {formatUnreadBadgeCount(unreadMentionCount)}
                      </span>
                    ) : null}
                    {lastActivityAt !== null ? (
                      <time
                        className="channel-activity"
                        dateTime={lastActivityAt}
                        title={`Last activity: ${formatLastActivityTitle(lastActivityAt)}`}
                      >
                        {formatLastActivityLabel(lastActivityAt)}
                      </time>
                    ) : null}
                  </li>
                );
              })}
            </ul>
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
              <p className="sidebar-loading muted" role="status">
                Loading Channels…
              </p>
            ) : null}
            <a
              className="sidebar-browse-link"
              href={CHANNEL_DIRECTORY_PATH}
              aria-current={isDirectoryView ? "page" : undefined}
              onClick={(event) => handleNavClick(event, CHANNEL_DIRECTORY_PATH)}
            >
              Browse channels
            </a>
          </nav>
          <nav className="sidebar-section" aria-label="Direct messages">
            <h2 className="sidebar-heading">Direct messages</h2>
            {directMessages.length > 0 ? (
              <ul className="channel-list dm-list">
                {directMessages.map((entry) => {
                  const href = dmConversationPath(entry.id);
                  const current = dmConversationId === entry.id;
                  return (
                    <li
                      className={`dm-item${entry.unreadCount > 0 ? " dm-item--unread" : ""}`}
                      key={entry.id}
                      data-conversation-id={entry.id}
                    >
                      <a
                        className="channel-link dm-link"
                        href={href}
                        aria-current={current ? "page" : undefined}
                        onClick={(event) => handleNavClick(event, href)}
                      >
                        <span
                          className="avatar dm-link-avatar"
                          style={{ backgroundColor: entry.counterpart.avatar.color }}
                          aria-hidden="true"
                        >
                          {entry.counterpart.avatar.initials}
                        </span>
                        <span className="dm-link-copy">
                          <span className="dm-link-name">{entry.counterpart.displayName}</span>
                          <span className="dm-link-handle">@{entry.counterpart.handle}</span>
                        </span>
                        {entry.lastActivityAt !== null ? (
                          <time
                            className="channel-activity dm-link-activity"
                            dateTime={entry.lastActivityAt}
                            title={`Last activity: ${formatLastActivityTitle(entry.lastActivityAt)}`}
                          >
                            {formatLastActivityLabel(entry.lastActivityAt)}
                          </time>
                        ) : null}
                      </a>
                      {entry.unreadCount > 0 ? (
                        <span
                          className="unread-badge"
                          data-testid="conversation-unread-badge"
                          data-unread-count={entry.unreadCount}
                          aria-label={formatUnreadMessageCount(entry.unreadCount)}
                        >
                          {formatUnreadBadgeCount(entry.unreadCount)}
                        </span>
                      ) : null}
                      {entry.unreadMentionCount > 0 ? (
                        <span
                          className="mention-badge"
                          data-testid="conversation-mention-badge"
                          data-unread-mention-count={entry.unreadMentionCount}
                          aria-label={formatUnreadMentionCount(entry.unreadMentionCount)}
                          title={formatUnreadMentionCount(entry.unreadMentionCount)}
                        >
                          @ {formatUnreadBadgeCount(entry.unreadMentionCount)}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : conversations !== null ? (
              <p className="sidebar-empty muted">No direct messages yet.</p>
            ) : null}
            <a
              className="sidebar-browse-link"
              href={DIRECT_MESSAGE_NEW_PATH}
              aria-current={isNewDmView ? "page" : undefined}
              onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
            >
              New message
            </a>
          </nav>
          {adminLinks.length > 0 ? (
            <nav className="sidebar-section" aria-label="Administration">
              <h2 className="sidebar-heading">Administration</h2>
              <ul className="channel-list">
                {adminLinks.map((link) => (
                  <li key={link.path}>
                    <a
                      className="channel-link"
                      href={link.path}
                      aria-current={link.current ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, link.path)}
                    >
                      {link.label}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
        </aside>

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
          ) : isNewDmView ? (
            <NewDirectMessagePage
              session={session}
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
              initialThreadRootId={initialThreadRootId}
              onThreadRouteChange={handleThreadRouteChange}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          ) : (
            <ChannelPage
              key={channelSlug ?? generalChannel.slug}
              session={session}
              slug={channelSlug ?? generalChannel.slug}
              conversations={conversations}
              conversationsError={conversationsError}
              onRefreshConversations={refreshConversations}
              onConversationReadState={handleConversationReadState}
              initialThreadRootId={initialThreadRootId}
              onThreadRouteChange={handleThreadRouteChange}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
            />
          )}
        </main>
      </div>

      {profileOpen ? (
        <ProfileDialog
          session={session}
          onSessionChange={onSessionChange}
          onSignedOut={onSignedOut}
          onClose={closeProfile}
        />
      ) : null}
    </div>
  );
}
