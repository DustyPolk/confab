import { useCallback, useEffect, useState } from "react";

import type {
  AuthSessionResponse,
  ConversationReadState,
  ConversationSummary,
  MemberDirectoryEntry,
  Message,
} from "../shared/api";
import { useMentionCandidates } from "./MentionAutocomplete";
import { MessageItem } from "./MessageItem";
import {
  MessageStreamComposer,
  MessageStreamOlderPagination,
  useMessageStream,
  type MessageStreamScope,
} from "./MessageStream";
import { ThreadPanel } from "./ThreadPanel";

/**
 * What this timeline is attached to. An existing Conversation (Channel or DM)
 * loads history and sends through the Conversation Messages API; a new-DM
 * target has no Conversation yet, shows an empty composer, and creates the DM
 * only when its first Message is sent through `POST /api/dm/:recipient/messages`.
 */
export type ConversationTimelineTarget =
  | { kind: "conversation"; conversationId: string }
  | { kind: "new_dm"; recipient: MemberDirectoryEntry };

/**
 * Which active Members are eligible for Handle autocomplete in this
 * Conversation: the Channel's members, or the DM's two participants.
 */
export type ConversationMentionScope =
  | { kind: "channel"; channelId: string }
  | { kind: "dm"; counterpart: MemberDirectoryEntry };

export interface ConversationTimelineProps {
  target: ConversationTimelineTarget;
  session: AuthSessionResponse;
  /**
   * True when the acting Member is an Admin viewing a public Channel; Admins
   * may delete any Message there (public-Channel moderation) but never edit
   * others' Messages and have no override in private Channels or DMs.
   */
  canModeratePublicChannel?: boolean;
  /** Accessible name of the timeline region, for example "#general Messages". */
  regionLabel: string;
  /** Composer placeholder, for example "Message #general" or "Message @ada". */
  placeholder: string;
  /** Empty-state description shown when the Conversation has no Messages. */
  emptyDescription: string;
  /** Empty-state title; defaults to "No messages yet". */
  emptyTitle?: string;
  onSignedOut: () => void;
  onRefreshConversations: () => Promise<ConversationSummary[] | null>;
  /** Called when the server reports the acting Member no longer has access. */
  onAccessLost: () => Promise<void>;
  /**
   * Eligibility scope for composer Handle autocomplete. A new-DM target derives
   * its candidates from the recipient; an existing Conversation passes the
   * Channel or DM scope so non-members and non-participants are never offered.
   */
  mentionScope?: ConversationMentionScope;
  /**
   * Reports the acting Member's updated Conversation read state (from a read
   * response) so the shell's sidebar unread badge clears without waiting for
   * the matching `read-state.updated` event.
   */
  onConversationReadState?: (state: ConversationReadState) => void;
  /**
   * Root Message ID from a `?thread=` deep link (for example a Reply Mention
   * link): mounts with that Thread panel open. Changes to this prop open the
   * requested Thread (and a cleared query closes it).
   */
  initialThreadRootId?: string | null;
  /**
   * Reports Thread open/close so the parent route can mirror the `?thread=`
   * deep-link query (`rootMessageId` when open, `null` when closed).
   */
  onThreadRouteChange?: (rootMessageId: string | null) => void;
  /**
   * Called after a new-DM first Message created or resolved its Conversation,
   * once the sidebar refresh has run. The parent navigates to the DM view.
   */
  onDirectMessageSent?: (
    conversation: ConversationSummary,
    message: Message,
  ) => void | Promise<void>;
}

/**
 * Shared Message timeline and composer for Channels and DMs, plus the inline
 * Thread panel opened from a root Message. All stream state, optimistic sends,
 * mutations, realtime reconciliation, read-marker scheduling, and composer
 * logic live in `MessageStream`.
 */
export function ConversationTimeline({
  target,
  session,
  canModeratePublicChannel = false,
  regionLabel,
  placeholder,
  emptyDescription,
  emptyTitle = "No messages yet",
  onSignedOut,
  onRefreshConversations,
  onAccessLost,
  onConversationReadState,
  initialThreadRootId = null,
  onThreadRouteChange,
  onDirectMessageSent,
  mentionScope,
}: ConversationTimelineProps): React.JSX.Element {
  const conversationId = target.kind === "conversation" ? target.conversationId : null;
  const userId = session.user.id;
  const [selectedRootId, setSelectedRootId] = useState<string | null>(
    initialThreadRootId ?? null,
  );

  const mentionCandidates = useMentionCandidates({
    kind:
      target.kind === "new_dm"
        ? "new_dm"
        : mentionScope?.kind === "channel"
          ? "channel"
          : mentionScope?.kind === "dm"
            ? "dm"
            : "none",
    channelId: mentionScope?.kind === "channel" ? mentionScope.channelId : null,
    counterpart: mentionScope?.kind === "dm" ? mentionScope.counterpart : null,
    recipient: target.kind === "new_dm" ? target.recipient : null,
    session,
    onUnauthorized: onSignedOut,
  });

  const streamScope: MessageStreamScope =
    target.kind === "conversation"
      ? {
          kind: "conversation",
          conversationId: target.conversationId,
          onRefreshConversations,
          onConversationReadState,
        }
      : {
          kind: "new_dm",
          recipient: target.recipient,
          onRefreshConversations,
          onDirectMessageSent,
        };

  const stream = useMessageStream({
    scope: streamScope,
    session,
    mentionCandidates,
    mentionListboxId: "message-mention-listbox",
    onSignedOut,
    onAccessLost,
  });

  useEffect(() => {
    setSelectedRootId(initialThreadRootId ?? null);
  }, [conversationId, initialThreadRootId]);

  const handleOpenThread = useCallback(
    (rootMessageId: string): void => {
      setSelectedRootId(rootMessageId);
      onThreadRouteChange?.(rootMessageId);
    },
    [onThreadRouteChange],
  );

  const handleCloseThread = useCallback((): void => {
    setSelectedRootId(null);
    onThreadRouteChange?.(null);
  }, [onThreadRouteChange]);

  const threadOpen = conversationId !== null && selectedRootId !== null;

  return (
    <div
      className={`conversation-workspace${threadOpen ? " conversation-workspace--thread-open" : ""}`}
    >
      <section className="channel-timeline" aria-label={regionLabel}>
        {stream.loadError !== null ? (
          <div className="channel-list-state">
            <div className="alert alert--error" role="alert">
              {stream.loadError}
            </div>
            <button className="button button--ghost" type="button" onClick={stream.retryLoad}>
              Try again
            </button>
          </div>
        ) : stream.loading ? (
          <p className="muted" role="status">
            Loading messages…
          </p>
        ) : (
          <>
            <MessageStreamOlderPagination older={stream.older} noun="messages" />

            {stream.entries.length === 0 ? (
              <div className="conversation-empty">
                <p className="empty-title">{emptyTitle}</p>
                <p className="muted">{emptyDescription}</p>
              </div>
            ) : (
              <ol className="message-list" aria-label="Messages">
                {stream.entries.map((entry) => (
                  <MessageItem
                    key={
                      entry.kind === "sent" ? entry.message.id : `local:${entry.clientMessageId}`
                    }
                    entry={entry}
                    currentUserId={userId}
                    canModeratePublicChannel={canModeratePublicChannel}
                    onOpenThread={conversationId !== null ? handleOpenThread : undefined}
                    onRetry={stream.retry}
                    retryDisabled={stream.sending}
                    viewerThreadState={
                      entry.kind === "sent" ? stream.viewerThreadStateFor(entry.message) : null
                    }
                    onEditMessage={stream.editMessage}
                    onDeleteMessage={stream.deleteMessage}
                    onAddReaction={stream.addReaction}
                    onRemoveReaction={stream.removeReaction}
                  />
                ))}
              </ol>
            )}
          </>
        )}

        <MessageStreamComposer
          controller={stream.composer}
          className="message-composer"
          inputId="message-composer-input"
          attachmentsInputId="message-composer-attachments"
          errorId="message-body-error"
          hintId="message-composer-hint"
          ariaLabel="Message text"
          placeholder={placeholder}
          submitLabel="Send"
        />
      </section>

      {threadOpen && conversationId !== null && selectedRootId !== null ? (
        <ThreadPanel
          key={`${conversationId}:${selectedRootId}`}
          conversationId={conversationId}
          rootMessageId={selectedRootId}
          session={session}
          canModeratePublicChannel={canModeratePublicChannel}
          onClose={handleCloseThread}
          onSignedOut={onSignedOut}
          onAccessLost={onAccessLost}
          onRootUpdated={stream.handleRootUpdated}
          onRootMessageChanged={stream.handleRootMessageChanged}
          mentionCandidates={mentionCandidates}
          onThreadReadState={stream.handleThreadReadState}
        />
      ) : null}
    </div>
  );
}
