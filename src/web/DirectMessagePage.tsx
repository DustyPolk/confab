import { useCallback, useEffect, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  NotificationPreferenceLevel,
} from "../shared/api";
import { LoadingNote, useConnection } from "./connection";
import { ConversationPinsPanel } from "./ConversationPinsPanel";
import { ConversationTimeline } from "./ConversationTimeline";
import { PinIcon } from "./Icons";
import { NotificationPreferencePicker } from "./NotificationPreferencePicker";
import { usePresence } from "./presence";
import { useOpenedConversations } from "./opened-conversations-context";
import { useConversationPins } from "./use-conversation-pins";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";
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
 * One existing 1:1 DM view. The counterpart header and shared Message timeline
 * are shown only when the DM Conversation appears in the acting Member's
 * Conversations, which the server returns only for its two fixed participants.
 * Unknown Conversation IDs, DMs the Member does not participate in, and
 * non-participant Admins all get one generic unavailable state that reveals no
 * existence, participant, or Message data. DMs have no Members panel and no
 * leave/hide/close control.
 */
export function DirectMessagePage({
  session,
  conversationId,
  conversations,
  conversationsError,
  onRefreshConversations,
  onConversationReadState,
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
  const presence = usePresence();
  const [pinsOpen, setPinsOpen] = useState(false);
  const conversation =
    conversations?.find(
      (entry) => entry.kind === "dm" && entry.id === conversationId && entry.dm !== null,
    ) ?? null;
  const rawCounterpart = conversation?.dm?.counterpart ?? null;
  const counterpart = rawCounterpart !== null ? resolveUser(rawCounterpart) : null;

  useEffect(() => {
    setPinsOpen(false);
  }, [conversationId]);

  useEffect(() => {
    if (initialThreadRootId !== null) {
      setPinsOpen(false);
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
        setPinsOpen(false);
      }
      onThreadRouteChange?.(rootMessageId);
    },
    [onThreadRouteChange],
  );

  const handleTogglePins = useCallback((): void => {
    setPinsOpen((open) => {
      const next = !open;
      if (next && initialThreadRootId !== null) {
        onThreadRouteChange?.(null);
      }
      return next;
    });
  }, [initialThreadRootId, onThreadRouteChange]);

  if (conversation !== null && counterpart !== null) {
    return (
      <div className="channel-view dm-view">
        <header className="conversation-header dm-header">
          <div className="dm-header-identity">
            <UserAvatar
              avatar={counterpart.avatar}
              size="sm"
              className="dm-header-avatar"
              testId="dm-counterpart-avatar"
              presence={presence.statusOf(counterpart.id)}
            />
            <div className="dm-header-copy">
              <h2>{counterpart.displayName}</h2>
              <p className="conversation-subtitle">
                @{counterpart.handle} · Direct message in {session.workspace.name}
              </p>
            </div>
          </div>
          <div className="conversation-header-actions" inert={!serverReached}>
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
          </div>
        </header>

        <ConversationTimeline
          target={{ kind: "conversation", conversationId }}
          session={session}
          regionLabel={`Messages with ${counterpart.displayName}`}
          placeholder={`Message @${counterpart.handle}`}
          emptyDescription={`Messages with ${counterpart.displayName} will appear here.`}
          onSignedOut={onSignedOut}
          onRefreshConversations={onRefreshConversations}
          onAccessLost={handleAccessLost}
          mentionScope={{ kind: "dm", counterpart }}
          onConversationReadState={onConversationReadState}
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
            pinsOpen ? (
              <ConversationPinsPanel
                conversationPath={dmConversationPath(conversationId)}
                currentUserId={session.user.id}
                pins={pins.pins}
                loading={pins.loading}
                error={pins.error}
                onRetry={pins.retry}
                onUnpin={pins.unpinMessage}
                onNavigate={onNavigate}
                onClose={() => setPinsOpen(false)}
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
          Direct messages are visible only to their two participants. Check the link, or start a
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
