import { useCallback } from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
} from "../shared/api";
import { ConversationTimeline } from "./ConversationTimeline";
import { DIRECT_MESSAGE_NEW_PATH } from "./router";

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
  /** Thread root from a `?thread=` deep link; opens the Thread panel on load. */
  initialThreadRootId?: string | null;
  /** Mirrors Thread open/close into the `?thread=` route query. */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  onNavigate: (path: string) => void;
  onSignedOut: () => void;
}

function isModifiedClick(event: React.MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0
  );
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
  initialThreadRootId = null,
  onThreadRouteChange,
  onNavigate,
  onSignedOut,
}: DirectMessagePageProps): React.JSX.Element {
  const conversation =
    conversations?.find(
      (entry) => entry.kind === "dm" && entry.id === conversationId && entry.dm !== null,
    ) ?? null;
  const counterpart = conversation?.dm?.counterpart ?? null;

  const handleAccessLost = useCallback(async (): Promise<void> => {
    await onRefreshConversations();
  }, [onRefreshConversations]);

  if (conversation !== null && counterpart !== null) {
    return (
      <div className="channel-view dm-view">
        <header className="conversation-header dm-header">
          <div className="dm-header-identity">
            <span
              className="avatar dm-header-avatar"
              data-testid="dm-counterpart-avatar"
              style={{ backgroundColor: counterpart.avatar.color }}
              aria-hidden="true"
            >
              {counterpart.avatar.initials}
            </span>
            <div className="dm-header-copy">
              <h2>{counterpart.displayName}</h2>
              <p className="conversation-subtitle">
                @{counterpart.handle} · Direct message in {session.workspace.name}
              </p>
            </div>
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
          onThreadRouteChange={onThreadRouteChange}
        />
      </div>
    );
  }

  if (conversations === null) {
    if (conversationsError === null) {
      return (
        <div className="channel-view dm-view">
          <div className="conversation-empty">
            <p className="muted" role="status">
              Loading direct message…
            </p>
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
            onClick={(event) => {
              if (isModifiedClick(event)) {
                return;
              }
              event.preventDefault();
              onNavigate(DIRECT_MESSAGE_NEW_PATH);
            }}
          >
            Start a new message
          </a>
        </div>
      </section>
    </div>
  );
}
