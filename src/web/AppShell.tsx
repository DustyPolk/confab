import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
} from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import {
  formatUnreadBadgeCount,
  formatUnreadMentionCount,
  formatUnreadMessageCount,
} from "../shared/read-state";
import { AdminResetWarning } from "./AdminResetWarning";
import {
  ApiRequestError,
  fetchConversationPins,
  fetchMembers,
  leaveChannel,
  restoreChannel,
  markWholeConversationRead,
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
import { AlertsOffMark, PauseMenuItems, useAlertSettingsControl } from "./alert-settings";
import { ArchivedProvider } from "./archived";
import { ChannelPage } from "./ChannelPage";
import { ArchiveChannelDialog, RenameChannelDialog } from "./ChannelSettingsDialogs";
import { DirectMessagePage } from "./DirectMessagePage";
import {
  AtSignIcon,
  BookmarkIcon,
  ClockIcon,
  BellIcon,
  BellOffIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CompassIcon,
  ComposeIcon,
  HashIcon,
  HomeIcon,
  LockIcon,
  LogOutIcon,
  MailIcon,
  MessageSquareIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  ReplyThreadIcon,
  SearchIcon,
  ShieldIcon,
  SlidersIcon,
  SmilePlusIcon,
  SunIcon,
  UserIcon,
  UsersIcon,
} from "./Icons";
import { NeedsServer, useConnection } from "./connection";
import { dateText } from "./date-text";
import { deviceCopy, type DeviceStart } from "./device-copy";
import {
  AdminInvitesPage,
  AdminMembersPage,
  AdminWorkspacePage,
  ChannelDirectoryPage,
  CustomEmojiPage,
  LaterListPage,
  ScheduledMessagesPage,
  loadLaterScreens,
  MentionsPage,
  NewDirectMessagePage,
  SearchPage,
  ThreadsPage,
} from "./later-screens";
import {
  CustomStatusMark,
  CustomStatusProvider,
  CustomStatusText,
  useCustomStatusSource,
} from "./custom-status";
import { CustomEmojiProvider, useCustomEmojiSource } from "./custom-emoji";
import { CustomStatusDialog, CustomStatusMenuItems } from "./CustomStatusDialog";
import {
  LaterDueBadge,
  LaterListProvider,
  LaterNoticeRegion,
  useLaterListSource,
} from "./later-list";
import { ScheduledFailedBadge, useScheduledMessageCounts } from "./scheduled-messages";
import { LeaveChannelConfirm } from "./LeaveChannelConfirm";
import { DraftMark } from "./DraftMark";
import type { Drafts } from "./drafts";
import { DraftsProvider } from "./drafts-context";
import { nextOpenChannel, type OpenChannel } from "./open-channel";
import { createOpenedConversations } from "./opened-conversations";
import { OpenedConversationsProvider } from "./opened-conversations-context";
import { dropOpeningAnswers } from "./opening-answers";
import { createDefaultPushBrowser, listenForNotificationOpen, pushApi } from "./push-dom";
import { createPushStore } from "./push-store";
import { PauseDialog } from "./PauseDialog";
import { ProfileDialog, type ProfileTab } from "./ProfileDialog";
import { DirectMessageAvatar } from "./DirectMessageAvatar";
import { UserAvatar } from "./UserAvatar";
import { TwoFactorNotices } from "./TwoFactorNotices";
import { QuickSwitcher } from "./QuickSwitcher";
import { usePhoneLayout } from "./phone-layout";
import { usePresence } from "./presence";
import { useRealtime, useWebTransport } from "./realtime";
import { countUnreadThreads } from "./conversation-state";
import { createSidebarSyncStore } from "./sidebar-sync";
import { signOutOfDevice } from "./sign-out";
import { useDeviceCopy } from "./use-device-copy";
import { useUserIdentity } from "./user-identity";
import {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  CONVERSATION_LIST_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  DM_RECIPIENT_QUERY_PARAM,
  HOME_PATH,
  CUSTOM_EMOJI_PATH,
  LATER_PATH,
  SCHEDULED_PATH,
  THREADS_PATH,
  MENTIONS_PATH,
  SEARCH_PATH,
  buildConversationMessagePath,
  channelPath,
  dmConversationPath,
  handleSpaLinkClick,
  parseAppRoute,
  previousPathname,
  withChannelSlug,
} from "./router";
import { AppMenuActionsProvider, type AppMenuActions } from "./context-menu/app-actions";
import { copyToClipboard } from "./context-menu/menu-clipboard";
import { WebhooksDialog } from "./WebhooksDialog";
import { buildChannelMenu } from "./context-menu/menus/channel";
import { buildDirectMessageMenu } from "./context-menu/menus/dm";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { formatShortcut } from "./shortcuts";
import { useTheme, type ThemePreference } from "./theme";
import { ThemePicker } from "./ThemePicker";

interface AppShellProps {
  session: AuthSessionResponse;
  /** What the Device copy holds for this screen, to show until the server answers. */
  saved: DeviceStart["saved"];
  /** The Member's Drafts. They outlive the shell, which leaves the screen for some pages. */
  drafts: Drafts;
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

const fullText = dateText();

function formatLastActivityTitle(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : fullText(date);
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

/** The screens that the phone tab bar leads to. */
const TAB_PATHS: ReadonlySet<string> = new Set([CONVERSATION_LIST_PATH, MENTIONS_PATH, SEARCH_PATH]);

/** How long a sidebar menu action error stays on screen before it clears itself. */
const MENU_ERROR_VISIBLE_MS = 5000;

/**
 * Two-column authenticated shell:
 * - Workspace sidebar: Workspace `<h1>`, Quick Switcher trigger, Message search, Threads, Mentions, Later, Scheduled,
 *   Channels, Direct messages, Admin links, and the Account and Theme footer.
 * - Main Conversation / view canvas (`<main className="shell-main">`).
 *
 * A phone (`<= 760px`) shows one of them at a time. The sidebar is the `/home` screen, with a tab
 * bar for the screens around it; everything else opens over it with a way back.
 */
export function AppShell({
  session,
  saved,
  drafts,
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
  const { opened, serverReached } = useConnection();
  const { manageInvites, manageMembers, manageWorkspace } = session.capabilities;
  useEffect(() => {
    if (!opened) {
      return undefined;
    }
    const controller = new AbortController();
    void loadLaterScreens(
      { manageInvites, manageMembers, manageWorkspace },
      controller.signal,
    );
    return () => controller.abort();
  }, [opened, manageInvites, manageMembers, manageWorkspace]);
  const transport = useWebTransport();
  const theme = useTheme();
  const roleLabel = membership.role === "admin" ? "Admin" : "Member";
  const route = parseAppRoute(pathname, search);
  const isMembersView = route.kind === "admin_members" && session.capabilities.manageMembers;
  const isInvitesView = route.kind === "admin_invites" && session.capabilities.manageInvites;
  const isWorkspaceView = route.kind === "admin_workspace" && session.capabilities.manageWorkspace;
  const phoneLayout = usePhoneLayout();
  const isListView = route.kind === "conversation_list";
  const isMentionsView = route.kind === "mentions";
  const isThreadsView = route.kind === "threads";
  const isLaterView = route.kind === "later";
  const isScheduledView = route.kind === "scheduled";
  const isEmojiView = route.kind === "custom_emoji";
  const isSearchView = route.kind === "search";
  const searchQuery = route.kind === "search" ? route.query : "";
  const isDirectoryView = route.kind === "channel_directory";
  const isNewDmView = route.kind === "dm_new";
  const needsServer =
    isMembersView ||
    isInvitesView ||
    isWorkspaceView ||
    isDirectoryView ||
    isThreadsView ||
    isMentionsView ||
    isLaterView ||
    isScheduledView ||
    isEmojiView ||
    isSearchView ||
    isNewDmView;
  const dmConversationId = route.kind === "dm" ? route.conversationId : null;
  const channelSlug =
    route.kind === "home"
      ? generalChannel.slug
      : route.kind === "channel" ||
          route.kind === "channel_projects" ||
          route.kind === "channel_whiteboards" ||
          route.kind === "channel_notes"
        ? route.slug
        : null;
  // The Channel's Projects, Whiteboards, or Notes, open in place of its Messages.
  const channelContentRoute =
    route.kind === "channel_projects" ||
    route.kind === "channel_whiteboards" ||
    route.kind === "channel_notes"
      ? route
      : null;
  const isNamedChannelRoute = route.kind === "channel" || channelContentRoute !== null;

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
  const [profileTab, setProfileTab] = useState<ProfileTab | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [channelsExpanded, setChannelsExpanded] = useState(true);
  const [dmsExpanded, setDmsExpanded] = useState(true);
  const [adminExpanded, setAdminExpanded] = useState(true);

  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const youTabRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  const sidebarStore = useMemo(
    () =>
      createSidebarSyncStore({
        transport,
        currentUserId: session.user.id,
        saved: saved?.shell.conversations,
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
    refreshedAt: conversationsRefreshedAt,
  } = useSyncExternalStore(
    sidebarStore.subscribe,
    sidebarStore.getSnapshot,
    sidebarStore.getSnapshot,
  );

  // Asked only when a Reminder is set. The stores it reads are made further down.
  const notifiesRef = useRef<() => boolean>(() => false);
  const {
    list: laterList,
    notice: laterNotice,
    closeNotice: closeLaterNotice,
    dialog: reminderDialog,
  } = useLaterListSource(
    opened,
    conversationsRefreshedAt === null ? null : conversations,
    onSignedOut,
    () => notifiesRef.current(),
  );

  const scheduledCounts = useScheduledMessageCounts(opened, onSignedOut, () =>
    laterList.announce({
      text: "A scheduled message could not be sent.",
      failed: true,
      path: SCHEDULED_PATH,
    }),
  );

  const {
    source: customStatuses,
    setOwn: setOwnStatus,
    clearOwn: clearOwnStatus,
  } = useCustomStatusSource(opened, user.id, onSignedOut);
  const customEmoji = useCustomEmojiSource(
    opened,
    () => onNavigate(CUSTOM_EMOJI_PATH),
    onSignedOut,
  );
  const alertSettings = useAlertSettingsControl(opened, onSignedOut);
  const [pauseDialogOpen, setPauseDialogOpen] = useState(false);
  const closePauseDialog = useCallback((): void => setPauseDialogOpen(false), []);
  const [statusDialogOpen, setStatusDialogOpen] = useState(false);
  const closeStatusDialog = useCallback((): void => setStatusDialogOpen(false), []);
  /** For a menu item, which closes with its menu: does it, and says how it went. */
  async function runFromMenu(
    action: () => Promise<void>,
    done: string,
    failure: string,
  ): Promise<void> {
    try {
      await action();
      laterList.announce({ text: done, failed: false });
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      laterList.announce({
        text: caught instanceof ApiRequestError ? caught.message : failure,
        failed: true,
      });
    }
  }

  const refreshConversations = useCallback(
    (): Promise<ConversationSummary[] | null> => {
      // Often because access was lost, so nothing from the opening answer may be used after it.
      dropOpeningAnswers();
      return sidebarStore.refresh();
    },
    [sidebarStore],
  );

  const onSignedOutRef = useRef(onSignedOut);
  onSignedOutRef.current = onSignedOut;
  // A new one for each connection and Member: signing out and in never finds what was kept before.
  const openedConversations = useMemo(
    () => {
      const created = createOpenedConversations({
        transport,
        fetchPins: async (conversationId, signal) =>
          (await fetchConversationPins(conversationId, signal)).pins,
        fetchMembers: async (signal) => (await fetchMembers(signal)).members,
        onSignedOut: () => onSignedOutRef.current(),
        onAccessLost: async () => {
          await refreshConversations();
        },
        currentUser: session.user,
        onSave: (conversation) => void deviceCopy.saveConversation(conversation),
        onDropped: (conversationId) => {
          drafts.drop(conversationId);
          void deviceCopy.forgetConversation(conversationId);
        },
      });
      if (saved?.conversation != null) {
        created.restore([saved.conversation]);
      }
      return created;
    },
    [transport, drafts, refreshConversations, session.user.id],
  );
  useDeviceCopy({
    session,
    sidebarStore,
    openedConversations,
    drafts,
    transport,
    savedConversationId: saved?.conversation?.id ?? null,
  });
  useEffect(() => {
    // The list is right after a lost connection too, when the event that ended access was missed.
    const unsubscribe = sidebarStore.subscribe(() => {
      const { conversations: listed, refreshedAt } = sidebarStore.getSnapshot();
      if (listed !== null && refreshedAt !== null) {
        const listedIds = new Set(listed.map((conversation) => conversation.id));
        openedConversations.keepOnly(listedIds);
        drafts.keepOnly(listedIds);
      }
    });
    return () => {
      unsubscribe();
      openedConversations.clear();
      drafts.save();
    };
  }, [drafts, openedConversations, sidebarStore]);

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
              conversation.kind === "dm" && conversation.dm?.counterpart?.id === userId,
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

  const joinedChannels = useMemo(
    (): ChannelSummary[] =>
      conversations !== null
        ? conversations.flatMap(({ channel }) => (channel === null ? [] : [channel]))
        : generalChannel.joined
          ? [generalChannel]
          : [],
    [conversations, generalChannel],
  );
  const listIsCurrent = conversationsRefreshedAt !== null;
  const [lastOpenChannel, setLastOpenChannel] = useState<OpenChannel | null>(null);
  const openChannel = nextOpenChannel(
    lastOpenChannel,
    channelSlug,
    joinedChannels,
    listIsCurrent,
  );
  if (
    openChannel?.id !== lastOpenChannel?.id ||
    openChannel?.slug !== lastOpenChannel?.slug ||
    openChannel?.confirmed !== lastOpenChannel?.confirmed
  ) {
    setLastOpenChannel(openChannel);
  }
  const activeConversationId =
    dmConversationId ??
    openChannel?.id ??
    (channelSlug === generalChannel.slug ? generalChannel.id : null);

  // The address had an old name of the Channel, or the Channel was renamed while it is
  // open. The page stays: only its address changes.
  const shownChannel = joinedChannels.find(({ id }) => id === openChannel?.id);
  const openChannelSlug = shownChannel?.slug;
  useEffect(() => {
    if (
      listIsCurrent &&
      isNamedChannelRoute &&
      openChannelSlug !== undefined &&
      openChannelSlug !== channelSlug
    ) {
      onNavigate(`${withChannelSlug(pathname, openChannelSlug)}${search}`, { replace: true });
    }
  }, [
    channelSlug,
    isNamedChannelRoute,
    listIsCurrent,
    onNavigate,
    openChannelSlug,
    pathname,
    search,
  ]);

  const [menuActionError, setMenuActionError] = useState<string | null>(null);
  /** A private Channel the sidebar menu asked to leave, waiting for the Member to confirm. */
  const [pendingLeave, setPendingLeave] = useState<{ id: string; slug: string } | null>(null);
  const [leavingFromMenu, setLeavingFromMenu] = useState(false);
  const [channelDialog, setChannelDialog] = useState<{
    kind: "rename" | "archive" | "webhooks";
    channel: ChannelSummary;
  } | null>(null);
  const closeChannelDialog = useCallback((): void => setChannelDialog(null), []);
  const handleRenameChannel = useCallback(
    (channel: ChannelSummary): void => setChannelDialog({ kind: "rename", channel }),
    [],
  );
  const handleArchiveChannel = useCallback(
    (channel: ChannelSummary): void => setChannelDialog({ kind: "archive", channel }),
    [],
  );
  const handleWebhooks = useCallback(
    (channel: ChannelSummary): void => setChannelDialog({ kind: "webhooks", channel }),
    [],
  );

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

  const handleRestoreChannel = useCallback(
    async (channelId: string): Promise<string | null> => {
      try {
        await restoreChannel(channelId);
        await refreshConversations();
        return null;
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return null;
          }
          return error.message;
        }
        return "Could not restore the Channel. Please try again.";
      }
    },
    [onSignedOut, refreshConversations],
  );

  const archivedId = (shownChannel?.archivedAt ?? null) === null ? null : openChannel?.id;
  const archivedChannel = useMemo(
    () => (archivedId == null ? null : { restore: () => handleRestoreChannel(archivedId) }),
    [archivedId, handleRestoreChannel],
  );

  const sidebarMenuTargets = useContextMenuTargets((target) => {
    if (!serverReached) {
      return null;
    }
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
          const result = await markWholeConversationRead(conversationId);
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
      isArchived: (channel?.archivedAt ?? null) !== null,
      actions: {
        ...actions,
        rename: () => {
          if (channel !== null) {
            handleRenameChannel(channel);
          }
        },
        webhooks: () => {
          if (channel !== null) {
            handleWebhooks(channel);
          }
        },
        archive: () => {
          if (channel !== null) {
            handleArchiveChannel(channel);
          }
        },
        restore: () => {
          void handleRestoreChannel(conversationId).then(setMenuActionError);
        },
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

  // The saved list may lack a Conversation that is new. Only the server's list says it isn't there.
  const listedConversations =
    conversationsRefreshedAt === null &&
    conversations?.some(
      (entry) => entry.id === dmConversationId || entry.id === openChannel?.id,
    ) !== true
      ? null
      : conversations;

  // Projects, Whiteboards, and Notes hide the Messages, so new ones there must still alert.
  const visibleConversationId = channelContentRoute !== null ? null : activeConversationId;
  const alertRefs = useRef({
    currentUserId: session.user.id,
    activeConversationId: visibleConversationId,
    alertSettings,
    onNavigate,
  });
  alertRefs.current = {
    currentUserId: session.user.id,
    activeConversationId: visibleConversationId,
    alertSettings,
    onNavigate,
  };

  const alertAdapter = useMemo(() => createDefaultBrowserAlertAdapter(), []);
  const pushStore = useMemo(
    () =>
      createPushStore({
        userId: session.user.id,
        browser: createDefaultPushBrowser(alertAdapter),
        api: pushApi,
      }),
    [alertAdapter, session.user.id],
  );
  useEffect(() => {
    void pushStore.resume();
    return listenForNotificationOpen((path) => alertRefs.current.onNavigate(path));
  }, [pushStore]);

  const alertController = useMemo(
    () =>
      createBrowserAlertController({
        adapter: {
          ...alertAdapter,
          // With push on, the server notifies this device; showing both would alert twice.
          showNotification: (payload) => {
            if (pushStore.getSnapshot().status !== "on") {
              alertAdapter.showNotification(payload);
            }
          },
        },
        getCurrentUserId: () => alertRefs.current.currentUserId,
        getActiveConversationId: () => alertRefs.current.activeConversationId,
        getConversations: () => sidebarStore.getSnapshot().conversations,
        areAlertsOff: () => alertRefs.current.alertSettings.offUntil() !== null,
        onNavigate: (path) => alertRefs.current.onNavigate(path),
      }),
    [sidebarStore, alertAdapter, pushStore],
  );

  notifiesRef.current = () =>
    pushStore.getSnapshot().status === "on" ||
    (alertController.getSettings().desktopEnabled && alertController.getPermission() === "granted");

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
        if (!serverReached) {
          return;
        }
        setAccountMenuOpen(false);
        setQuickSwitcherOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        if (!serverReached) {
          return;
        }
        setAccountMenuOpen(false);
        setQuickSwitcherOpen(false);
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
        }
      }
    }
    document.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [accountMenuOpen, onNavigate, pathname, serverReached]);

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
        !(target instanceof Element && target.closest("[data-account-trigger]") !== null)
      ) {
        setAccountMenuOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [accountMenuOpen]);

  // The list of Conversations is the sidebar on wide screens, so there it needs something beside it.
  useEffect(() => {
    if (isListView && !phoneLayout) {
      onNavigate(HOME_PATH, { replace: true });
    }
  }, [isListView, phoneLayout, onNavigate]);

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
    } else if (isThreadsView) {
      title = `Threads · ${workspace.name} · Confab`;
    } else if (isLaterView) {
      title = `Later · ${workspace.name} · Confab`;
    } else if (isScheduledView) {
      title = `Scheduled · ${workspace.name} · Confab`;
    } else if (isEmojiView) {
      title = `Custom emoji · ${workspace.name} · Confab`;
    } else if (isSearchView) {
      title = `Search · ${workspace.name} · Confab`;
    } else if (isNewDmView) {
      title = `New message · ${workspace.name} · Confab`;
    } else if (dmConversationId !== null) {
      const dm =
        conversations?.find((entry) => entry.kind === "dm" && entry.id === dmConversationId)?.dm ??
        null;
      title =
        dm !== null
          ? `Direct message with ${directMessageName(directMessagePeople(dm).map(resolveUser))} · ${workspace.name} · Confab`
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
    isThreadsView,
    isLaterView,
    isScheduledView,
    isEmojiView,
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
      await signOutOfDevice();
      onSignedOut();
    } catch (error) {
      setSignOutError(
        error instanceof Error ? error.message : "Could not sign out. Please try again.",
      );
    } finally {
      setSigningOut(false);
    }
  }

  const closeProfile = useCallback((): void => {
    setProfileTab(null);
    (accountButtonRef.current?.offsetParent == null ? youTabRef : accountButtonRef).current?.focus();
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
  const channelsInUse = joinedChannels.filter(({ archivedAt }) => archivedAt === null);
  const directMessages = (conversations ?? []).flatMap((conversation) =>
    conversation.kind === "dm" && conversation.dm !== null
      ? [
          {
            id: conversation.id,
            lastActivityAt: conversation.lastActivityAt,
            people: directMessagePeople(conversation.dm).map(resolveUser),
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

  const unreadThreads = countUnreadThreads(conversations);
  const unreadThreadsLabel = `${formatUnreadBadgeCount(unreadThreads)} ${
    unreadThreads === 1 ? "thread" : "threads"
  } with unread replies`;

  function navigateAndClose(path: string): void {
    setQuickSwitcherOpen(false);
    setAccountMenuOpen(false);
    onNavigate(path);
  }

  function handleNavClick(event: React.MouseEvent<HTMLAnchorElement>, path: string): void {
    handleSpaLinkClick(event, path, (nextPath) => navigateAndClose(nextPath));
  }

  function handleConversationClick(
    event: React.MouseEvent<HTMLAnchorElement>,
    path: string,
    conversationId: string,
  ): void {
    handleNavClick(event, path);
    // Prevented means that it opens here and not in a new tab.
    if (event.defaultPrevented && conversationId === activeConversationId) {
      openedConversations.openAgain(conversationId);
    }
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

  function tabLink(
    path: string,
    label: string,
    icon: React.JSX.Element,
    current: boolean,
    unread = 0,
  ): React.JSX.Element {
    return (
      <a
        className="tab-bar-item"
        href={path}
        aria-current={current ? "page" : undefined}
        inert={!serverReached && path !== CONVERSATION_LIST_PATH}
        // Tabs switch places; only opening something from them adds a step to go back.
        onClick={(event) => handleSpaLinkClick(event, path, (to) => onNavigate(to, { replace: true }))}
      >
        {icon}
        <span>{label}</span>
        {unread > 0 ? (
          <span className="mention-badge tab-bar-badge" aria-label={formatUnreadMentionCount(unread)}>
            {formatUnreadBadgeCount(unread)}
          </span>
        ) : null}
      </a>
    );
  }

  const isTabScreen = isListView || isMentionsView || isSearchView;

  const shell = (
    <div
      className={`shell${isListView ? " shell--list" : ""}`}
      data-realtime-status={realtime.status}
    >
      {!serverReached ? (
        <span className="realtime-status" role="status" data-testid="not-connected">
          Not connected
        </span>
      ) : realtime.status === "reconnecting" ? (
        <span className="realtime-status" role="status" data-testid="realtime-status">
          Reconnecting…
        </span>
      ) : null}

      {signOutError !== null ? (
        <div className="shell-alert alert alert--error" role="alert">
          {signOutError}
        </div>
      ) : null}

      <AdminResetWarning emailEnabled={session.emailEnabled} onSignedOut={onSignedOut} />
      <TwoFactorNotices onSignedOut={onSignedOut} />
      <LaterNoticeRegion notice={laterNotice} onClose={closeLaterNotice} onNavigate={onNavigate} />
      {reminderDialog}

      <div className="slack-frame">
        {isTabScreen ? null : (
          <a
            className="phone-back"
            data-testid="phone-back"
            href={CONVERSATION_LIST_PATH}
            aria-label="Back"
            onClick={(event) =>
              handleSpaLinkClick(event, CONVERSATION_LIST_PATH, (path) => {
                const from = previousPathname();
                if (from !== null && TAB_PATHS.has(from)) {
                  window.history.back();
                } else {
                  onNavigate(path);
                }
              })
            }
          >
            <ChevronLeftIcon size={22} />
          </a>
        )}
        <div className="slack-nav-cluster" data-testid="slack-nav-cluster">
          <aside className="slack-sidebar" aria-label="Workspace sidebar" {...sidebarMenuTargets}>
            <div className="slack-sidebar-header">
              <h1 className="slack-workspace-title" title={workspace.name}>
                <a
                  className="slack-workspace-link"
                  href={HOME_PATH}
                  onClick={(event) => handleNavClick(event, HOME_PATH)}
                >
                  <span className="slack-workspace-badge" aria-hidden="true">
                    {workspaceMonogram(workspace.name)}
                  </span>
                  <span className="slack-workspace-name">{workspace.name}</span>
                </a>
              </h1>
              <a
                className="slack-compose-btn"
                inert={!serverReached}
                href={DIRECT_MESSAGE_NEW_PATH}
                aria-label="Compose new direct message"
                title="New direct message"
                onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
              >
                <ComposeIcon size={17} />
              </a>
            </div>

            <div className="slack-sidebar-scroll">
              <div className="sidebar-tools" inert={!serverReached}>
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
                  <span>Jump to…</span>
                  <kbd className="slack-jump-kbd">{formatShortcut(["mod"], "K")}</kbd>
                </button>

                <div className={`channel-item${isSearchView ? " channel-item--active" : ""}`}>
                  <a
                    className="channel-link"
                    href={SEARCH_PATH}
                    data-testid="topbar-search-button"
                    aria-label="Search messages"
                    aria-current={isSearchView ? "page" : undefined}
                    title={`Search messages (${formatShortcut(["mod", "shift"], "F")})`}
                    onClick={(event) => handleNavClick(event, SEARCH_PATH)}
                  >
                    <span className="channel-link-icon">
                      <SearchIcon size={15} />
                    </span>
                    <span className="channel-link-label">Search</span>
                  </a>
                </div>
              </div>

              <nav className="sidebar-section" aria-label="Threads, Mentions, and Later" inert={!serverReached}>
                <ul className="channel-list">
                  <li className={`channel-item${isThreadsView ? " channel-item--active" : ""}`}>
                    <a
                      className="channel-link"
                      href={THREADS_PATH}
                      aria-current={isThreadsView ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, THREADS_PATH)}
                    >
                      <span className="channel-link-icon">
                        <ReplyThreadIcon size={15} />
                      </span>
                      <span className="channel-link-label">Threads</span>
                    </a>
                    {unreadThreads > 0 ? (
                      <span
                        className="unread-badge"
                        data-testid="threads-nav-badge"
                        aria-label={unreadThreadsLabel}
                        title={unreadThreadsLabel}
                      >
                        {formatUnreadBadgeCount(unreadThreads)}
                      </span>
                    ) : null}
                  </li>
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
                  <li className={`channel-item${isLaterView ? " channel-item--active" : ""}`}>
                    <a
                      className="channel-link"
                      href={LATER_PATH}
                      aria-current={isLaterView ? "page" : undefined}
                      onClick={(event) => handleNavClick(event, LATER_PATH)}
                    >
                      <span className="channel-link-icon">
                        <BookmarkIcon size={15} />
                      </span>
                      <span className="channel-link-label">Later</span>
                    </a>
                    <LaterDueBadge />
                  </li>
                  {isScheduledView || scheduledCounts.waiting + scheduledCounts.failed > 0 ? (
                    <li
                      className={`channel-item${isScheduledView ? " channel-item--active" : ""}`}
                    >
                      <a
                        className="channel-link"
                        href={SCHEDULED_PATH}
                        aria-current={isScheduledView ? "page" : undefined}
                        onClick={(event) => handleNavClick(event, SCHEDULED_PATH)}
                      >
                        <span className="channel-link-icon">
                          <ClockIcon size={15} />
                        </span>
                        <span className="channel-link-label">Scheduled</span>
                      </a>
                      <ScheduledFailedBadge failed={scheduledCounts.failed} />
                    </li>
                  ) : null}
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
                    className="sidebar-section-add"
                    inert={!serverReached}
                    href={CHANNEL_DIRECTORY_PATH}
                    aria-label="Browse channels"
                    onClick={(event) => handleNavClick(event, CHANNEL_DIRECTORY_PATH)}
                  >
                    <PlusIcon size={18} />
                  </a>
                </div>

                {channelsExpanded ? (
                  <>
                    <ul className="channel-list">
                      {channelsInUse.map((channel) => {
                        const href = channel.isGeneral ? HOME_PATH : channelPath(channel.slug);
                        const current = activeConversationId === channel.id;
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
                              onClick={(event) => handleConversationClick(event, href, channel.id)}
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
                            {current ? null : <DraftMark conversationId={channel.id} />}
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
                      inert={!serverReached}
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
                    className="sidebar-section-add"
                    inert={!serverReached}
                    href={DIRECT_MESSAGE_NEW_PATH}
                    aria-label="New message"
                    onClick={(event) => handleNavClick(event, DIRECT_MESSAGE_NEW_PATH)}
                  >
                    <PlusIcon size={18} />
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
                          const everyone = entry.people
                            .map(({ displayName, handle }) => `${displayName} (@${handle})`)
                            .join(", ");
                          const dmTitle =
                            entry.lastActivityAt !== null
                              ? `${everyone} · Last activity: ${formatLastActivityTitle(entry.lastActivityAt)}`
                              : everyone;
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
                                onClick={(event) => handleConversationClick(event, href, entry.id)}
                              >
                                <DirectMessageAvatar people={entry.people} size="xs" showPresence />
                                <span className="channel-link-label">
                                  {directMessageName(entry.people)}
                                </span>
                                {entry.people.length === 1 ? (
                                  <CustomStatusMark userId={entry.people[0]!.id} />
                                ) : null}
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
                              {current ? null : <DraftMark conversationId={entry.id} />}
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
                      inert={!serverReached}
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
                <nav
                  className="sidebar-section"
                  aria-label="Administration"
                  inert={!serverReached}
                >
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

            <div className="slack-sidebar-footer">
              <button
                ref={accountButtonRef}
                type="button"
                className="slack-account-trigger"
                data-testid="account-menu-trigger"
                data-account-trigger=""
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-label={`Account menu for ${user.displayName} (@${user.handle})`}
                aria-describedby="alerts-off-mark"
                title={`${user.displayName} (@${user.handle}) · ${roleLabel}`}
                onClick={() => setAccountMenuOpen((open) => !open)}
              >
                <UserAvatar avatar={user.avatar} size="sm" testId="avatar-initials" />
                <span className="slack-account-trigger-name">{user.displayName}</span>
                <CustomStatusMark userId={user.id} />
                <AlertsOffMark control={alertSettings} id="alerts-off-mark" />
              </button>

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
            </div>
          </aside>
        </div>

        <main className="shell-main">
          {isListView ? null : needsServer ? (
            <NeedsServer>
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
                  joinedChannels={joinedChannels}
                  onRestore={handleRestoreChannel}
                  onRefreshConversations={refreshConversations}
                  onNavigate={onNavigate}
                  onSignedOut={onSignedOut}
                />
              ) : isThreadsView ? (
                <ThreadsPage
                  session={session}
                  conversations={conversationsRefreshedAt === null ? null : conversations}
                  joinedChannels={joinedChannels}
                  onNavigate={onNavigate}
                  onSignedOut={onSignedOut}
                />
              ) : isMentionsView ? (
                <MentionsPage
                  session={session}
                  joinedChannels={joinedChannels}
                  onNavigate={onNavigate}
                  onSignedOut={onSignedOut}
                />
              ) : isLaterView ? (
                <LaterListPage
                  session={session}
                  conversations={conversationsRefreshedAt === null ? null : conversations}
                  joinedChannels={joinedChannels}
                  onNavigate={onNavigate}
                  onSignedOut={onSignedOut}
                />
              ) : isScheduledView ? (
                <ScheduledMessagesPage
                  session={session}
                  conversations={conversationsRefreshedAt === null ? null : conversations}
                  joinedChannels={joinedChannels}
                  onNavigate={onNavigate}
                  onSignedOut={onSignedOut}
                />
              ) : isEmojiView ? (
                <CustomEmojiPage session={session} onSignedOut={onSignedOut} />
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
              ) : null}
            </NeedsServer>
          ) : dmConversationId !== null ? (
            <DirectMessagePage
              key={dmConversationId}
              session={session}
              conversationId={dmConversationId}
              conversations={listedConversations}
              conversationsError={conversationsError}
              onRefreshConversations={refreshConversations}
              onConversationReadState={handleConversationReadState}
              onMarkedUnread={sidebarStore.showMarkedUnread}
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
            <ArchivedProvider value={archivedChannel}>
              <ChannelPage
                key={openChannel?.id ?? channelSlug}
                session={session}
                slug={channelSlug ?? generalChannel.slug}
                channelId={openChannel?.id ?? null}
                contentRoute={channelContentRoute}
                conversations={listedConversations}
                conversationsError={conversationsError}
                onRefreshConversations={refreshConversations}
                onRename={handleRenameChannel}
                onArchive={handleArchiveChannel}
                onWebhooks={handleWebhooks}
                onConversationReadState={handleConversationReadState}
                onMarkedUnread={sidebarStore.showMarkedUnread}
                onNotificationPreferenceChange={handleNotificationPreferenceChange}
                initialThreadRootId={initialThreadRootId}
                targetMessageSequence={targetMessageSequence}
                targetReplyMessageId={targetReplyMessageId}
                onClearMessageAnchor={handleClearMessageAnchor}
                onThreadRouteChange={handleThreadRouteChange}
                onNavigate={onNavigate}
                onSignedOut={onSignedOut}
              />
            </ArchivedProvider>
          )}
        </main>
      </div>

      {isTabScreen ? (
        <nav className="tab-bar" aria-label="Main">
          {tabLink(CONVERSATION_LIST_PATH, "Home", <HomeIcon size={22} />, isListView)}
          {tabLink(
            MENTIONS_PATH,
            "Mentions",
            <AtSignIcon size={22} />,
            isMentionsView,
            totalUnreadMentions,
          )}
          {tabLink(SEARCH_PATH, "Search", <SearchIcon size={22} />, isSearchView)}
          <button
            ref={youTabRef}
            type="button"
            className="tab-bar-item"
            data-testid="you-tab"
            data-account-trigger=""
            aria-haspopup="menu"
            aria-expanded={accountMenuOpen}
            onClick={() => setAccountMenuOpen((open) => !open)}
          >
            <UserAvatar avatar={user.avatar} size="xs" />
            <AlertsOffMark control={alertSettings} />
            <span>You</span>
          </button>
        </nav>
      ) : null}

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
              <span className="slack-account-status">
                <CustomStatusMark userId={user.id} />
                <CustomStatusText userId={user.id} className="slack-account-handle" />
              </span>
            </div>
          </div>

          <CustomStatusMenuItems
            userId={user.id}
            disabled={!serverReached}
            onSet={() => {
              setAccountMenuOpen(false);
              setStatusDialogOpen(true);
            }}
            onClear={() => {
              setAccountMenuOpen(false);
              void runFromMenu(
                clearOwnStatus,
                "Status cleared.",
                "Could not clear your status. Please try again.",
              );
            }}
          />
          <PauseMenuItems
            control={alertSettings}
            disabled={!serverReached}
            onPause={() => {
              setAccountMenuOpen(false);
              setPauseDialogOpen(true);
            }}
            onTurnOn={() => {
              setAccountMenuOpen(false);
              void runFromMenu(
                alertSettings.turnOn,
                "Notifications are on.",
                "Could not turn notifications on. Please try again.",
              );
            }}
          />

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
            <ThemePicker palette={theme.palette} mode={theme.resolved} onSelect={theme.setPalette} />
          </div>

          <div className="slack-account-divider" />

          <button
            type="button"
            role="menuitem"
            className="slack-account-menu-btn"
            disabled={!serverReached}
            onClick={() => {
              setAccountMenuOpen(false);
              setProfileTab("profile");
            }}
          >
            <UserIcon size={15} />
            <span>Profile &amp; password</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="slack-account-menu-btn"
            disabled={!serverReached}
            onClick={() => {
              setAccountMenuOpen(false);
              setProfileTab("notifications");
            }}
          >
            <BellIcon size={15} />
            <span>Notifications</span>
          </button>
          <a
            role="menuitem"
            className="slack-account-menu-btn"
            inert={!serverReached}
            href={CUSTOM_EMOJI_PATH}
            onClick={(event) => handleNavClick(event, CUSTOM_EMOJI_PATH)}
          >
            <SmilePlusIcon size={15} />
            <span>Custom emoji</span>
          </a>

          {/* Wide screens list these in the sidebar */}
          {phoneLayout
            ? adminLinks.map((link) => (
                <a
                  key={link.path}
                  role="menuitem"
                  className="slack-account-menu-btn"
                  inert={!serverReached}
                  href={link.path}
                  onClick={(event) => handleNavClick(event, link.path)}
                >
                  {renderAdminIcon(link.icon)}
                  <span>{link.path === ADMIN_WORKSPACE_PATH ? "Workspace settings" : link.label}</span>
                </a>
              ))
            : null}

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

      {channelDialog?.kind === "rename" ? (
        <RenameChannelDialog
          channel={channelDialog.channel}
          onClose={closeChannelDialog}
          onChanged={refreshConversations}
          onSignedOut={onSignedOut}
        />
      ) : channelDialog?.kind === "archive" ? (
        <ArchiveChannelDialog
          channel={channelDialog.channel}
          onClose={closeChannelDialog}
          onChanged={refreshConversations}
          onSignedOut={onSignedOut}
        />
      ) : channelDialog?.kind === "webhooks" ? (
        <WebhooksDialog
          channel={channelDialog.channel}
          onClose={closeChannelDialog}
          onSignedOut={onSignedOut}
        />
      ) : null}

      {statusDialogOpen ? (
        <CustomStatusDialog
          userId={user.id}
          onSave={setOwnStatus}
          onClose={closeStatusDialog}
          onSignedOut={onSignedOut}
        />
      ) : null}

      {pauseDialogOpen ? (
        <PauseDialog control={alertSettings} onClose={closePauseDialog} onSignedOut={onSignedOut} />
      ) : null}

      {profileTab !== null ? (
        <ProfileDialog
          initialTab={profileTab}
          session={session}
          alertController={alertController}
          alertSettings={alertSettings}
          pushStore={pushStore}
          onSessionChange={onSessionChange}
          onSignedOut={onSignedOut}
          onClose={closeProfile}
        />
      ) : null}
    </div>
  );

  return (
    <OpenedConversationsProvider value={openedConversations}>
      <DraftsProvider value={drafts}>
        <AppMenuActionsProvider value={menuActions}>
          <LaterListProvider value={laterList}>
            <CustomStatusProvider value={customStatuses}>
              <CustomEmojiProvider value={customEmoji}>{shell}</CustomEmojiProvider>
            </CustomStatusProvider>
          </LaterListProvider>
        </AppMenuActionsProvider>
      </DraftsProvider>
    </OpenedConversationsProvider>
  );
}
