import { useCallback, useEffect, useState } from "react";

import type {
  AuthSessionResponse,
  ChannelSummary,
  ConversationReadState,
  ConversationSummary,
  Message,
  NotificationPreferenceLevel,
} from "../shared/api";
import { findChannelBySlug } from "../shared/channels";
import { ArchivedNotice } from "./ArchivedNotice";
import { useArchivedChannel } from "./archived";
import { LoadingNote, NeedsServer, useConnection } from "./connection";
import {
  ApiRequestError,
  fetchChannels,
  joinChannel,
  leaveChannel,
} from "./api";
import { ChannelMembersPanel } from "./ChannelMembersPanel";
import { ChannelTabs } from "./ChannelTabs";
import { ChannelTopicDialog } from "./ChannelTopicDialog";
import { CreateTaskDialog } from "./CreateTaskDialog";
import { useContextMenuController } from "./context-menu/ContextMenuProvider";
import { channelSettingsItems } from "./context-menu/menus/channel";
import { ConversationPinsPanel } from "./ConversationPinsPanel";
import type { MarkedUnread } from "./conversation-sync";
import { ConversationTimeline } from "./ConversationTimeline";
import { ChannelNotes, ChannelProjects, ChannelWhiteboards } from "./later-screens";
import { LeaveChannelConfirm } from "./LeaveChannelConfirm";
import { HashIcon, LockIcon, MoreIcon, PencilIcon, PinIcon, UsersIcon } from "./Icons";
import { FavoriteButton } from "./FavoriteButton";
import { NotificationPreferencePicker } from "./NotificationPreferencePicker";
import { useChannelMembers } from "./use-channel-members";
import { useOpenedConversations } from "./opened-conversations-context";
import { useConversationPins } from "./use-conversation-pins";
import { useNoteListStore } from "./use-notes";
import { useProjectListStore } from "./use-projects";
import { useWhiteboardListStore } from "./use-whiteboards";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";
import {
  CHANNEL_DIRECTORY_PATH,
  HOME_PATH,
  channelPath,
  handleSpaLinkClick,
  type AppRoute,
} from "./router";

interface ChannelPageProps {
  session: AuthSessionResponse;
  /** The name in the address, which the Channel may have had before. */
  slug: string;
  /** The Channel, when the Member is in it. It stays the same when the Channel is renamed. */
  channelId: string | null;
  /** Set when the Channel's Projects, Whiteboards, or Notes are open in place of its Messages. */
  contentRoute?: Extract<
    AppRoute,
    { kind: "channel_projects" | "channel_whiteboards" | "channel_notes" }
  > | null;
  conversations: ConversationSummary[] | null;
  conversationsError: string | null;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  onRename: (channel: ChannelSummary) => void;
  onArchive: (channel: ChannelSummary) => void;
  onWebhooks: (channel: ChannelSummary) => void;
  onConversationReadState?: (state: ConversationReadState) => void;
  onMarkedUnread?: (marked: MarkedUnread) => () => void;
  onFavoriteChange: (conversationId: string, favorite: boolean) => void;
  onNotificationPreferenceChange?: (
    conversationId: string,
    level: NotificationPreferenceLevel,
  ) => void;
  initialThreadRootId?: string | null;
  targetMessageSequence?: number | null;
  targetReplyMessageId?: string | null;
  onClearMessageAnchor?: () => void;
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
  onSignedOut: () => void;
}

function channelSubtitle(channel: ChannelSummary, workspaceName: string): string {
  if (channel.isGeneral) {
    return `The shared Channel for everyone in ${workspaceName}.`;
  }
  if (channel.visibility === "public") {
    return `Public Channel in ${workspaceName}.`;
  }
  return `Private Channel in ${workspaceName}.`;
}

/**
 * Slack-style Channel view: compact 49px header with visibility icon, Members
 * avatar-stack trigger, and Leave control; independently scrolling timeline +
 * docked composer; and a mutually exclusive right-hand docked pane for either
 * the open Thread or Channel Members.
 */
export function ChannelPage({
  session,
  slug,
  channelId,
  contentRoute = null,
  conversations,
  conversationsError,
  onRefreshConversations,
  onRename,
  onArchive,
  onWebhooks,
  onConversationReadState,
  onMarkedUnread,
  onFavoriteChange,
  onNotificationPreferenceChange,
  initialThreadRootId = null,
  targetMessageSequence = null,
  targetReplyMessageId = null,
  onClearMessageAnchor,
  onThreadRouteChange,
  onNavigate,
  onSignedOut,
}: ChannelPageProps): React.JSX.Element {
  const { serverReached } = useConnection();
  const { resolveUser } = useUserIdentity();
  const [directory, setDirectory] = useState<ChannelSummary[] | null>(null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryAttempt, setDirectoryAttempt] = useState(0);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const [rightPaneMode, setRightPaneMode] = useState<"none" | "members" | "pins">("none");
  const [topicDialogOpen, setTopicDialogOpen] = useState(false);
  const [taskMessage, setTaskMessage] = useState<Message | null>(null);

  useEffect(() => {
    if (initialThreadRootId !== null) {
      setRightPaneMode("none");
    }
  }, [initialThreadRootId]);

  const generalChannel = session.generalChannel;
  const channelConversation =
    channelId === null ? null : (conversations?.find(({ id }) => id === channelId) ?? null);
  const conversationChannel = channelConversation?.channel ?? null;
  const joinedChannel =
    conversationChannel ??
    (slug === generalChannel.slug && generalChannel.joined ? generalChannel : null);
  const isFavorite = (channelConversation?.favoritedAt ?? null) !== null;
  const notificationPreference: NotificationPreferenceLevel =
    channelConversation?.notificationPreference ?? "mentions";
  const publicChannel = directory === null ? null : findChannelBySlug(directory, slug);

  const joinedChannelId = joinedChannel?.id ?? null;
  const archived = useArchivedChannel();
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const optionsMenu = useContextMenuController();

  // Only a Channel that the Member has not joined has to be looked up, and the list says which.
  const needsLookup = conversations !== null && joinedChannelId === null;
  useEffect(() => {
    if (!needsLookup) {
      return;
    }
    const controller = new AbortController();
    setDirectory(null);
    setDirectoryError(null);

    async function load(): Promise<void> {
      try {
        const result = await fetchChannels(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setDirectory(result.channels);
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.status === 401) {
            onSignedOut();
            return;
          }
          setDirectoryError(error.message);
          return;
        }
        setDirectoryError("Could not load Channels. Please try again.");
      }
    }

    void load();
    return () => {
      controller.abort();
    };
  }, [slug, needsLookup, directoryAttempt, onSignedOut]);

  useEffect(() => {
    setConfirmingLeave(false);
  }, [joinedChannelId]);

  const openedConversations = useOpenedConversations();
  const handleAccessLost = useCallback(
    async (caught?: unknown): Promise<void> => {
      if (joinedChannelId !== null) {
        openedConversations.refused(joinedChannelId, caught);
      }
      await onRefreshConversations();
    },
    [joinedChannelId, onRefreshConversations, openedConversations],
  );

  const channelMembers = useChannelMembers(joinedChannelId);
  const members = channelMembers?.members ?? null;

  const pins = useConversationPins(joinedChannelId, {
    onSignedOut,
    onAccessLost: handleAccessLost,
  });

  // Once one of these sections was opened, all three lists stay loaded and live, so
  // that switching between them does not wait for the server.
  const [contentOpened, setContentOpened] = useState(contentRoute !== null);
  if (contentRoute !== null && !contentOpened) {
    setContentOpened(true);
  }
  const contentChannelId = contentOpened ? joinedChannelId : null;
  const contentHandlers = { onSignedOut, onAccessLost: handleAccessLost };
  const noteList = useNoteListStore(contentChannelId, contentHandlers);
  const projectList = useProjectListStore(contentChannelId, contentHandlers);
  const whiteboardList = useWhiteboardListStore(contentChannelId, contentHandlers);

  const handleSelfRemoved = useCallback(async (): Promise<void> => {
    await onRefreshConversations();
    onNavigate(CHANNEL_DIRECTORY_PATH);
  }, [onNavigate, onRefreshConversations]);

  const handleThreadRouteChange = useCallback(
    (rootMessageId: string | null): void => {
      if (rootMessageId !== null) {
        setRightPaneMode("none");
      }
      onThreadRouteChange?.(rootMessageId);
    },
    [onThreadRouteChange],
  );

  const handleToggleMembers = useCallback((): void => {
    setRightPaneMode((current) => {
      const next = current === "members" ? "none" : "members";
      if (next !== "none" && initialThreadRootId !== null) {
        onThreadRouteChange?.(null);
      }
      return next;
    });
  }, [initialThreadRootId, onThreadRouteChange]);

  const handleTogglePins = useCallback((): void => {
    setRightPaneMode((current) => {
      const next = current === "pins" ? "none" : "pins";
      if (next !== "none" && initialThreadRootId !== null) {
        onThreadRouteChange?.(null);
      }
      return next;
    });
  }, [initialThreadRootId, onThreadRouteChange]);

  const handleTopicUpdated = useCallback(
    async (updatedChannel: ChannelSummary): Promise<void> => {
      setDirectory((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === updatedChannel.id ? updatedChannel : entry)),
      );
      await onRefreshConversations();
    },
    [onRefreshConversations],
  );

  async function handleJoin(): Promise<void> {
    if (joining || publicChannel === null) {
      return;
    }
    const channel = publicChannel;
    setJoining(true);
    setJoinError(null);
    try {
      const result = await joinChannel(channel.id);
      await onRefreshConversations();
      setDirectory((current) =>
        current === null
          ? current
          : current.map((entry) => (entry.id === result.channel.id ? result.channel : entry)),
      );
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setJoinError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onRefreshConversations();
        }
        return;
      }
      setJoinError("Could not join the Channel. Please try again.");
    } finally {
      setJoining(false);
    }
  }

  async function handleLeave(): Promise<void> {
    if (leaving || joinedChannel === null) {
      return;
    }
    const channel = joinedChannel;
    setLeaving(true);
    setLeaveError(null);
    setConfirmingLeave(false);
    try {
      await leaveChannel(channel.id);
      await onRefreshConversations();
      onNavigate(CHANNEL_DIRECTORY_PATH);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.status === 401) {
          onSignedOut();
          return;
        }
        setLeaveError(error.message);
        if (error.status === 403 || error.status === 404) {
          await onRefreshConversations();
        }
        return;
      }
      setLeaveError("Could not leave the Channel. Please try again.");
    } finally {
      setLeaving(false);
    }
  }

  function retryLoad(): void {
    setDirectoryAttempt((attempt) => attempt + 1);
    if (conversations === null) {
      void onRefreshConversations();
    }
  }

  if (joinedChannel !== null) {
    const previewAvatars = (members ?? []).slice(0, 3);
    const hasTopic = joinedChannel.topic !== null;
    const subtitle = joinedChannel.topic ?? channelSubtitle(joinedChannel, session.workspace.name);
    const canEditTopic =
      archived === null && (!joinedChannel.isGeneral || session.membership.role === "admin");
    const settingsActions = {
      rename: () => onRename(joinedChannel),
      webhooks: () => onWebhooks(joinedChannel),
      archive: () => onArchive(joinedChannel),
      restore: () => {
        setRestoreError(null);
        void archived?.restore().then(setRestoreError);
      },
    };
    const membersOpen = rightPaneMode === "members";
    const pinsOpen = rightPaneMode === "pins";
    const baseChannelPath = joinedChannel.isGeneral ? HOME_PATH : channelPath(joinedChannel.slug);

    // An open Project or Whiteboard has its own name and way back, which is all a phone shows.
    const contentIsOpen =
      (contentRoute?.kind === "channel_projects" && contentRoute.projectId !== null) ||
      (contentRoute?.kind === "channel_whiteboards" && contentRoute.whiteboardId !== null) ||
      (contentRoute?.kind === "channel_notes" && contentRoute.noteId !== null);

    const leaveButton = (inPane: boolean) => joinedChannel.isGeneral ? null : (
      <button
        className="button button--ghost channel-leave-btn"
        type="button"
        disabled={leaving || confirmingLeave}
        onClick={() => {
          if (joinedChannel.visibility === "private") {
            if (inPane) {
              // The question shows under the header, which the pane covers.
              setRightPaneMode("none");
            }
            setConfirmingLeave(true);
            return;
          }
          void handleLeave();
        }}
      >
        {leaving ? "Leaving…" : "Leave Channel"}
      </button>
    );

    return (
      <div className={`channel-view${contentIsOpen ? " channel-view--content" : ""}`}>
        <header className="conversation-header channel-header">
          <div className="conversation-header-main">
            <span className="conversation-header-icon" aria-hidden="true">
              {joinedChannel.visibility === "private" ? (
                <LockIcon size={17} />
              ) : (
                <HashIcon size={18} />
              )}
            </span>
            <div className="conversation-header-copy">
              <h2 aria-label={`#${joinedChannel.slug}`}>{joinedChannel.slug}</h2>
              {joinedChannel.isGeneral ? (
                <span className="visibility-badge visibility-badge--public">Default</span>
              ) : (
                <span className={`visibility-badge visibility-badge--${joinedChannel.visibility}`}>
                  {joinedChannel.visibility === "public" ? "Public" : "Private"}
                </span>
              )}
              {archived !== null ? (
                <span className="visibility-badge visibility-badge--archived" data-testid="channel-archived-badge">
                  Archived
                </span>
              ) : null}
              <p
                className={`conversation-subtitle${hasTopic ? " conversation-subtitle--topic" : ""}`}
                data-testid={hasTopic ? "channel-topic" : "channel-default-subtitle"}
                title={subtitle}
              >
                {subtitle}
              </p>
              {canEditTopic ? (
                <button
                  type="button"
                  className="channel-topic-edit-btn"
                  inert={!serverReached}
                  data-testid="edit-channel-topic-button"
                  aria-label={hasTopic ? "Edit channel topic" : "Add channel topic"}
                  title={hasTopic ? "Edit channel topic" : "Add channel topic"}
                  onClick={() => setTopicDialogOpen(true)}
                >
                  <PencilIcon size={13} />
                  <span>{hasTopic ? "Edit topic" : "Set topic"}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="button--icon channel-options-btn"
                inert={!serverReached}
                aria-label="Channel options"
                aria-haspopup="menu"
                title="Channel options"
                onClick={(event) => {
                  const button = event.currentTarget;
                  const { left, bottom } = button.getBoundingClientRect();
                  optionsMenu.open({
                    x: left,
                    y: bottom,
                    origin: "pointer",
                    restoreFocusTo: button,
                    items: channelSettingsItems({
                      isGeneral: joinedChannel.isGeneral,
                      isArchived: archived !== null,
                      actions: settingsActions,
                    }),
                  });
                }}
              >
                <MoreIcon size={16} />
              </button>
            </div>
          </div>

          <div className="conversation-header-actions" inert={!serverReached}>
            <FavoriteButton
              isFavorite={isFavorite}
              onChange={(favorite) => onFavoriteChange(joinedChannel.id, favorite)}
            />
            <NotificationPreferencePicker
              conversationId={joinedChannel.id}
              level={notificationPreference}
              onPreferenceChange={onNotificationPreferenceChange}
              onSignedOut={onSignedOut}
            />

            {contentRoute === null ? (
              <>
                <button
                  type="button"
                  className="channel-members-trigger conversation-pins-trigger"
                  data-testid="conversation-pins-toggle"
                  aria-expanded={pinsOpen}
                  aria-label={pins.pinCount > 0 ? `Pins (${pins.pinCount})` : "Pins"}
                  title="View pinned messages"
                  onClick={handleTogglePins}
                >
                  <PinIcon size={14} />
                  <span>Pins</span>
                  {pins.pinCount > 0 ? (
                    <span className="pins-count-badge" data-testid="conversation-pins-count">
                      {pins.pinCount}
                    </span>
                  ) : null}
                </button>

                <button
                  type="button"
                  className="channel-members-trigger"
                  data-testid="channel-members-toggle"
                  aria-expanded={membersOpen}
                  aria-label={
                    members !== null
                      ? `Members (${members.length})`
                      : "Members"
                  }
                  title="View Channel Members"
                  onClick={handleToggleMembers}
                >
                  {previewAvatars.length > 0 ? (
                    <span className="avatar-stack" aria-hidden="true">
                      {previewAvatars.map((member) => {
                        const resolved = resolveUser(member);
                        return <UserAvatar key={resolved.id} avatar={resolved.avatar} />;
                      })}
                    </span>
                  ) : (
                    <UsersIcon size={15} />
                  )}
                  <span>{members !== null ? members.length : "Members"}</span>
                </button>
              </>
            ) : null}

            {leaveButton(false)}
          </div>
        </header>

        {confirmingLeave ? (
          <LeaveChannelConfirm
            slug={joinedChannel.slug}
            leaving={leaving}
            onConfirm={() => {
              void handleLeave();
            }}
            onCancel={() => setConfirmingLeave(false)}
          />
        ) : null}

        {(leaveError ?? restoreError) !== null ? (
          <div className="alert alert--error header-alert" role="alert">
            {leaveError ?? restoreError}
          </div>
        ) : null}

        <ChannelTabs
          slug={joinedChannel.slug}
          messagesPath={baseChannelPath}
          active={
            contentRoute === null
              ? "messages"
              : contentRoute.kind === "channel_projects"
                ? "projects"
                : contentRoute.kind === "channel_notes"
                  ? "notes"
                  : "whiteboards"
          }
          onNavigate={onNavigate}
        />

        {contentRoute === null ? null : <ArchivedNotice />}

        {contentRoute?.kind === "channel_projects" ? (
          <NeedsServer>
            <ChannelProjects
              list={projectList}
              channel={joinedChannel}
              session={session}
              members={members}
              route={contentRoute}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
              onAccessLost={handleAccessLost}
            />
          </NeedsServer>
        ) : contentRoute?.kind === "channel_notes" ? (
          <NeedsServer>
            <ChannelNotes
              list={noteList}
              channel={joinedChannel}
              session={session}
              members={members}
              noteId={contentRoute.noteId}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
              onAccessLost={handleAccessLost}
            />
          </NeedsServer>
        ) : contentRoute?.kind === "channel_whiteboards" ? (
          <NeedsServer>
            <ChannelWhiteboards
              list={whiteboardList}
              channel={joinedChannel}
              session={session}
              members={members}
              whiteboardId={contentRoute.whiteboardId}
              onNavigate={onNavigate}
              onSignedOut={onSignedOut}
              onAccessLost={handleAccessLost}
            />
          </NeedsServer>
        ) : (
          <ConversationTimeline
            target={{ kind: "conversation", conversationId: joinedChannel.id }}
            session={session}
            canModeratePublicChannel={
              joinedChannel.visibility === "public" && session.membership.role === "admin"
            }
            regionLabel={`#${joinedChannel.slug} Messages`}
            placeholder={`Message #${joinedChannel.slug}`}
            emptyDescription={`Messages posted in #${joinedChannel.slug} will appear here.`}
            onSignedOut={onSignedOut}
            onRefreshConversations={onRefreshConversations}
            onAccessLost={handleAccessLost}
            mentionScope={{ kind: "channel", members }}
            onConversationReadState={onConversationReadState}
            onMarkedUnread={onMarkedUnread}
            initialThreadRootId={initialThreadRootId}
            targetMessageSequence={targetMessageSequence}
            targetReplyMessageId={targetReplyMessageId}
            onClearMessageAnchor={onClearMessageAnchor}
            onThreadRouteChange={handleThreadRouteChange}
            conversationPath={baseChannelPath}
            pinnedMessageIds={pins.pinnedMessageIds}
            onPinMessage={pins.pinMessage}
            onUnpinMessage={pins.unpinMessage}
            onCreateTask={setTaskMessage}
            rightPane={
              membersOpen && channelMembers !== null ? (
                <ChannelMembersPanel
                  channel={joinedChannel}
                  channelMembers={channelMembers}
                  session={session}
                  onSignedOut={onSignedOut}
                  onSelfRemoved={handleSelfRemoved}
                  onClose={() => setRightPaneMode("none")}
                  channelDetails={
                    <>
                      <p className="channel-details-topic">{subtitle}</p>
                      <div className="channel-details-notifications">
                        <NotificationPreferencePicker
                          conversationId={joinedChannel.id}
                          level={notificationPreference}
                          onPreferenceChange={onNotificationPreferenceChange}
                          onSignedOut={onSignedOut}
                        />
                      </div>
                      <div className="form-actions">
                        {canEditTopic ? (
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => setTopicDialogOpen(true)}
                          >
                            {hasTopic ? "Edit topic" : "Set topic"}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="button button--ghost"
                          onClick={() => onFavoriteChange(joinedChannel.id, !isFavorite)}
                        >
                          {isFavorite ? "Remove from favorites" : "Add to favorites"}
                        </button>
                        {channelSettingsItems({
                          isGeneral: joinedChannel.isGeneral,
                          isArchived: archived !== null,
                          actions: settingsActions,
                        }).map((item) =>
                          item.kind === "action" ? (
                            <button
                              key={item.id}
                              type="button"
                              className="button button--ghost"
                              onClick={item.onSelect}
                            >
                              {item.label}
                            </button>
                          ) : null,
                        )}
                        {leaveButton(true)}
                      </div>
                    </>
                  }
                />
              ) : pinsOpen ? (
                <ConversationPinsPanel
                  conversationPath={baseChannelPath}
                  currentUserId={session.user.id}
                  pins={pins.pins}
                  loading={pins.loading}
                  error={pins.error}
                  onRetry={pins.retry}
                  onUnpin={pins.unpinMessage}
                  onNavigate={onNavigate}
                  onClose={() => setRightPaneMode("none")}
                />
              ) : null
            }
          />
        )}

        {taskMessage?.conversationId === joinedChannel.id && archived === null ? (
          <CreateTaskDialog
            channel={joinedChannel}
            message={taskMessage}
            members={members}
            onNavigate={onNavigate}
            onClose={() => setTaskMessage(null)}
            onSignedOut={onSignedOut}
            onAccessLost={handleAccessLost}
          />
        ) : null}
        {topicDialogOpen && archived === null ? (
          <ChannelTopicDialog
            channel={joinedChannel}
            onClose={() => setTopicDialogOpen(false)}
            onUpdated={handleTopicUpdated}
            onSignedOut={onSignedOut}
          />
        ) : null}
      </div>
    );
  }

  if (conversations === null) {
    if (conversationsError === null) {
      return (
        <div className="channel-view">
          <div className="conversation-empty">
            <LoadingNote>Loading Channel…</LoadingNote>
          </div>
        </div>
      );
    }
    return (
      <div className="channel-view">
        <header className="conversation-header conversation-header--stacked">
          <h2>Could not load this Channel</h2>
          <p className="conversation-subtitle">
            Channels are unavailable right now. Check your connection and try again.
          </p>
        </header>
        <div className="page-scroll">
          <div className="page-scroll-inner">
            <div className="alert alert--error" role="alert">
              {conversationsError}
            </div>
            <div className="form-actions">
              <button
                className="button button--primary"
                type="button"
                onClick={() => {
                  void retryLoad();
                }}
              >
                Try again
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (directory === null && directoryError === null) {
    return (
      <div className="channel-view">
        <div className="conversation-empty">
          <LoadingNote>Loading Channel…</LoadingNote>
        </div>
      </div>
    );
  }

  if (directoryError !== null) {
    return (
      <div className="channel-view">
        <header className="conversation-header conversation-header--stacked">
          <h2>Could not load this Channel</h2>
          <p className="conversation-subtitle">
            Channels are unavailable right now. Check your connection and try again.
          </p>
        </header>
        <div className="page-scroll">
          <div className="page-scroll-inner">
            <div className="alert alert--error" role="alert">
              {directoryError}
            </div>
            <div className="form-actions">
              <button
                className="button button--primary"
                type="button"
                onClick={() => {
                  void retryLoad();
                }}
              >
                Try again
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (publicChannel !== null) {
    return (
      <div className="channel-view">
        <header className="conversation-header">
          <div className="conversation-header-main">
            <span className="conversation-header-icon" aria-hidden="true">
              <HashIcon size={18} />
            </span>
            <div className="conversation-header-copy">
              <h2 aria-label={`#${publicChannel.slug}`}>{publicChannel.slug}</h2>
              <span className="visibility-badge visibility-badge--public">Public</span>
              <p className="conversation-subtitle">
                {publicChannel.topic ??
                  `Public Channel in ${session.workspace.name}. Join to see its Members and Messages.`}
              </p>
            </div>
          </div>
        </header>
        <section className="channel-join-panel" aria-labelledby="channel-join-heading">
          <h3 id="channel-join-heading">You are not a member of #{publicChannel.slug}</h3>
          <p className="muted">
            Join this public Channel to see its Members and take part in the conversation.
          </p>
          {joinError !== null ? (
            <div className="alert alert--error" role="alert">
              {joinError}
            </div>
          ) : null}
          <div className="form-actions">
            <button
              className="button button--primary"
              type="button"
              disabled={joining}
              onClick={() => {
                void handleJoin();
              }}
            >
              {joining ? "Joining…" : `Join #${publicChannel.slug}`}
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="channel-view">
      <header className="conversation-header conversation-header--stacked">
        <h2>Channel unavailable</h2>
        <p className="conversation-subtitle">
          This Channel does not exist, or you do not have access to it.
        </p>
      </header>
      <section className="channel-denied" aria-label="Channel unavailable">
        <p className="empty-title">You cannot open this Channel</p>
        <p className="muted">
          Private Channels are visible only to their Members. Check the Channel name, or browse
          the public Channels you can join.
        </p>
        <div className="form-actions">
          <a
            className="button button--primary"
            href={CHANNEL_DIRECTORY_PATH}
            onClick={(event) => handleSpaLinkClick(event, CHANNEL_DIRECTORY_PATH, onNavigate)}
          >
            Browse public Channels
          </a>
        </div>
      </section>
    </div>
  );
}
