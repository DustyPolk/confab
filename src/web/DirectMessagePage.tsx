import { useCallback, useEffect, useMemo, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
} from "../shared/api";
import { directMessageName, directMessagePeople } from "../shared/dm";
import { CustomStatusMark, CustomStatusText } from "./custom-status";
import { LoadingNote, useConnection } from "./connection";
import { ConversationPinsPanel } from "./ConversationPinsPanel";
import type { MarkedUnread } from "./conversation-sync";
import { ConversationTimeline } from "./ConversationTimeline";
import { DirectMessageAvatar } from "./DirectMessageAvatar";
import { GroupPeoplePanel } from "./GroupPeoplePanel";
import { PinIcon, UsersIcon } from "./Icons";
import { FavoriteButton } from "./FavoriteButton";
import { NotificationPreferencePicker } from "./NotificationPreferencePicker";
import { useOpenedConversations } from "./opened-conversations-context";
import { useConversationPins } from "./use-conversation-pins";
import { useUserIdentity } from "./user-identity";
import { DIRECT_MESSAGE_NEW_PATH, dmConversationPath, handleSpaLinkClick } from "./router";

interface DirectMessagePageProps {
  session: AuthSessionResponse;
  /** DM Conversation ID from the `/dm/:conversationId` route. */
  conversationId: string;
  /** Sidebar summaries for the acting Member; null while loading. */
  conversations: ConversationSummary[] | null;
  conversationsError: string | null;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Reports updated Conversation read state so the sidebar badge clears. */
  onConversationReadState?: (state: ConversationReadState) => void;
  onMarkedUnread?: (marked: MarkedUnread) => () => void;
  onFavoriteChange: (conversationId: string, favorite: boolean) => void;
  onNotificationPreferenceChange?: (
    conversationId: string,
    level: NotificationPreferenceLevel,
  ) => void;
  /** Thread root from a `?thread=` deep link; opens the Thread panel on load. */
  initialThreadRootId?: string | null;
  /** Optional root Message sequence from `?message=` to anchor, scroll to, and highlight. */
  targetMessageSequence?: number | null;
  /** Optional Reply ID from `?reply=` to scroll to and highlight inside the open Thread. */
  targetReplyMessageId?: string | null;
  /** Clears `?message=` from the current URL when returning to live tail mode. */
  onClearMessageAnchor?: () => void;
  /** Mirrors Thread open/close into the `?thread=` route query. */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

/**
 * One existing DM view, of two people or a group. The header and shared Message timeline
 * are shown only when the DM Conversation appears in the acting Member's
 * Conversations, which the server returns only for its fixed participants.
 * Unknown Conversation IDs, DMs the Member does not participate in, and
 * non-participant Admins all get one generic unavailable state that reveals no
 * existence, participant, or Message data. A group can show who is in it; DMs have no
 * leave/hide/close control.
 */
export function DirectMessagePage({
  session,
  conversationId,
  conversations,
  conversationsError,
  onRefreshConversations,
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
}: DirectMessagePageProps): React.JSX.Element {
  const { serverReached } = useConnection();
  const { resolveUser } = useUserIdentity();
  /** What is open beside the Messages, apart from a Thread. */
  const [pane, setPane] = useState<"pins" | "people" | null>(null);
  const conversation =
    conversations?.find(
      (entry) => entry.kind === "dm" && entry.id === conversationId && entry.dm !== null,
    ) ?? null;
  const dm = conversation?.dm ?? null;
  const people = useMemo(
    () => (dm === null ? [] : directMessagePeople(dm).map(resolveUser)),
    [dm, resolveUser],
  );
  const mentionScope = useMemo(() => ({ kind: "dm" as const, people }), [people]);

  useEffect(() => {
    setPane(null);
  }, [conversationId]);

  useEffect(() => {
    if (initialThreadRootId !== null) {
      setPane(null);
    }
  }, [initialThreadRootId]);

  const openedConversations = useOpenedConversations();
  const handleAccessLost = useCallback(
    async (caught?: unknown): Promise<void> => {
      openedConversations.refused(conversationId, caught);
      await onRefreshConversations();
    },
    [conversationId, onRefreshConversations, openedConversations],
  );

  const pins = useConversationPins(conversation !== null ? conversationId : null, {
    onSignedOut,
    onAccessLost: handleAccessLost,
  });

  const handleThreadRouteChange = useCallback(
    (rootMessageId: string | null): void => {
      if (rootMessageId !== null) {
        setPane(null);
      }
      onThreadRouteChange?.(rootMessageId);
    },
    [onThreadRouteChange],
  );

  function togglePane(toggled: "pins" | "people"): void {
    const next = pane === toggled ? null : toggled;
    if (next !== null && initialThreadRootId !== null) {
      onThreadRouteChange?.(null);
    }
    setPane(next);
  }

  const [counterpart] = people;
  if (conversation !== null && counterpart !== undefined) {
    const isGroup = people.length > 1;
    const name = directMessageName(people);
    return (
      <div className="channel-view dm-view">
        <header className="conversation-header dm-header">
          <div className="dm-header-identity">
            <DirectMessageAvatar
              people={people}
              size="sm"
              testId="dm-counterpart-avatar"
              showPresence
            />
            <div className="dm-header-copy">
              <h2 title={isGroup ? name : undefined}>{name}</h2>
              {isGroup ? null : (
                <span className="dm-custom-status">
                  <CustomStatusMark userId={counterpart.id} />
                  <CustomStatusText userId={counterpart.id} className="conversation-status-text" />
                </span>
              )}
              <p className="conversation-subtitle">
                {isGroup
                  ? `Group message in ${session.workspace.name}`
                  : `@${counterpart.handle} · Direct message in ${session.workspace.name}`}
              </p>
            </div>
          </div>
          <div className="conversation-header-actions" inert={!serverReached}>
            <FavoriteButton
              isFavorite={conversation.favoritedAt !== null}
              onChange={(favorite) => onFavoriteChange(conversationId, favorite)}
            />
            <NotificationPreferencePicker
              conversationId={conversationId}
              level={conversation.notificationPreference}
              onPreferenceChange={onNotificationPreferenceChange}
              onSignedOut={onSignedOut}
            />

            <button
              type="button"
              className="channel-members-trigger conversation-pins-trigger"
              data-testid="conversation-pins-toggle"
              aria-expanded={pane === "pins"}
              aria-label={pins.pinCount > 0 ? `Pins (${pins.pinCount})` : "Pins"}
              title="View pinned messages"
              onClick={() => togglePane("pins")}
            >
              <PinIcon size={14} />
              <span>Pins</span>
              {pins.pinCount > 0 ? (
                <span className="pins-count-badge" data-testid="conversation-pins-count">
                  {pins.pinCount}
                </span>
              ) : null}
            </button>

            {isGroup ? (
              <button
                type="button"
                className="channel-members-trigger"
                data-testid="group-people-toggle"
                aria-expanded={pane === "people"}
                aria-label={`People (${people.length + 1})`}
                title="View who is in this group"
                onClick={() => togglePane("people")}
              >
                <UsersIcon size={15} />
                <span>{people.length + 1}</span>
              </button>
            ) : null}
          </div>
        </header>

        <ConversationTimeline
          target={{ kind: "conversation", conversationId }}
          session={session}
          regionLabel={`Messages with ${name}`}
          placeholder={isGroup ? "Message the group" : `Message @${counterpart.handle}`}
          emptyDescription={`Messages with ${name} will appear here.`}
          onSignedOut={onSignedOut}
          onRefreshConversations={onRefreshConversations}
          onAccessLost={handleAccessLost}
          mentionScope={mentionScope}
          onConversationReadState={onConversationReadState}
          onMarkedUnread={onMarkedUnread}
          initialThreadRootId={initialThreadRootId}
          targetMessageSequence={targetMessageSequence}
          targetReplyMessageId={targetReplyMessageId}
          onClearMessageAnchor={onClearMessageAnchor}
          onThreadRouteChange={handleThreadRouteChange}
          conversationPath={dmConversationPath(conversationId)}
          pinnedMessageIds={pins.pinnedMessageIds}
          onPinMessage={pins.pinMessage}
          onUnpinMessage={pins.unpinMessage}
          rightPane={
            pane === "pins" ? (
              <ConversationPinsPanel
                conversationPath={dmConversationPath(conversationId)}
                currentUserId={session.user.id}
                pins={pins.pins}
                loading={pins.loading}
                error={pins.error}
                onRetry={pins.retry}
                onUnpin={pins.unpinMessage}
                onNavigate={onNavigate}
                onClose={() => setPane(null)}
              />
            ) : pane === "people" && isGroup ? (
              <GroupPeoplePanel
                self={resolveUser(session.user)}
                people={people}
                onClose={() => setPane(null)}
              />
            ) : null
          }
        />
      </div>
    );
  }

  if (conversations === null) {
    if (conversationsError === null) {
      return (
        <div className="channel-view dm-view">
          <div className="conversation-empty">
            <LoadingNote>Loading direct message…</LoadingNote>
          </div>
        </div>
      );
    }
    return (
      <div className="channel-view dm-view">
        <header className="conversation-header">
          <h2>Could not load this direct message</h2>
          <p className="conversation-subtitle">
            Direct messages are unavailable right now. Check your connection and try again.
          </p>
        </header>
        <div className="alert alert--error" role="alert">
          {conversationsError}
        </div>
        <div className="form-actions">
          <button
            className="button button--primary"
            type="button"
            onClick={() => {
              void onRefreshConversations();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="channel-view dm-view">
      <header className="conversation-header">
        <h2>Direct message unavailable</h2>
        <p className="conversation-subtitle">
          This direct message does not exist, or you do not have access to it.
        </p>
      </header>
      <section className="channel-denied" aria-label="Direct message unavailable">
        <p className="empty-title">You cannot open this direct message</p>
        <p className="muted">
          Direct messages are visible only to the people in them. Check the link, or start a
          new direct message.
        </p>
        <div className="form-actions">
          <a
            className="button button--primary"
            href={DIRECT_MESSAGE_NEW_PATH}
            onClick={(event) => handleSpaLinkClick(event, DIRECT_MESSAGE_NEW_PATH, onNavigate)}
          >
            Start a new message
          </a>
        </div>
      </section>
    </div>
  );
}
