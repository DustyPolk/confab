import { useState } from "react";

import type { ConversationPin } from "../shared/api";
import { ApiRequestError } from "./api";
import { useIsArchived } from "./archived";
import { CloseIcon, PaperclipIcon, PinIcon } from "./Icons";
import { useAppMenuActions } from "./context-menu/app-actions";
import { resolveMessageRegionMenu } from "./context-menu/message-region";
import { useContextMenuTargets } from "./context-menu/use-context-menu-targets";
import { useLaterList } from "./later-list";
import { MarkdownBody } from "./MarkdownBody";
import { formatMessageTimestamp } from "./MessageItem";
import { messageJumpPath } from "./message-links";
import { handleSpaLinkClick } from "./router";
import { useUserIdentity } from "./user-identity";
import { UserAvatar } from "./UserAvatar";
import { hasProfile } from "./author-profile";
import { AuthorBadge } from "./AuthorBadge";

export interface ConversationPinsPanelProps {
  /** Base Conversation SPA path (`/` for `#general`, `/channels/:slug`, or `/dm/:id`). */
  conversationPath: string;
  currentUserId: string;
  pins: readonly ConversationPin[] | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onUnpin: (messageId: string) => Promise<void>;
  onNavigate: (path: string) => void;
  onClose: () => void;
}

function pinJumpHref(conversationPath: string, pin: ConversationPin): string {
  return messageJumpPath(conversationPath, {
    id: pin.message.id,
    sequence: pin.message.sequence,
    rootMessageId: pin.message.rootMessageId,
    rootSequence: pin.rootSequence,
  });
}

/**
 * Docked right-hand Conversation Pins pane (mutually exclusive with Thread and
 * Channel Members panes). Lists pinned live Messages newest-pinned-first with
 * who pinned them, an Unpin control, and click-to-jump navigation to the
 * pinned root Message or Thread Reply.
 */
export function ConversationPinsPanel({
  conversationPath,
  currentUserId,
  pins,
  loading,
  error,
  onRetry,
  onUnpin,
  onNavigate,
  onClose,
}: ConversationPinsPanelProps): React.JSX.Element {
  const { resolveUser } = useUserIdentity();
  const [unpinningId, setUnpinningId] = useState<string | null>(null);
  const [unpinError, setUnpinError] = useState<string | null>(null);

  async function handleUnpin(messageId: string): Promise<void> {
    if (unpinningId !== null) {
      return;
    }
    setUnpinningId(messageId);
    setUnpinError(null);
    try {
      await onUnpin(messageId);
    } catch (caught) {
      if (caught instanceof ApiRequestError) {
        setUnpinError(caught.message);
      } else {
        setUnpinError("Could not unpin the message. Please try again.");
      }
    } finally {
      setUnpinningId(null);
    }
  }

  const appActions = useAppMenuActions();
  const later = useLaterList();
  const archived = useIsArchived();
  const menuTargets = useContextMenuTargets((target) =>
    resolveMessageRegionMenu(target, {
      viewerId: currentUserId,
      canModeratePublicChannel: false,
      wired: { openThread: false, edit: false, delete: false, react: false, pin: !archived, createTask: false, markUnread: false },
      findMessage: (messageId) =>
        pins?.find((pin) => pin.message.id === messageId)?.message ?? null,
      isPinned: () => true,
      linkPath: (message) => {
        const pin = pins?.find((candidate) => candidate.message.id === message.id);
        return pin === undefined ? null : pinJumpHref(conversationPath, pin);
      },
      navigate: onNavigate,
      togglePin: (message) => {
        void handleUnpin(message.id);
      },
      openDirectMessage: appActions?.openDirectMessage,
      later,
    }),
  );

  return (
    <aside
      className="right-pane"
      role="region"
      aria-labelledby="conversation-pins-heading"
      data-testid="conversation-pins-panel"
    >
      <header className="right-pane-head">
        <div className="right-pane-title">
          <h3 id="conversation-pins-heading">Pinned messages</h3>
          {pins !== null ? (
            <span className="thread-panel-count" data-testid="pins-panel-count">
              {pins.length}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="button--icon"
          aria-label="Close pins"
          title="Close pins"
          onClick={onClose}
        >
          <CloseIcon size={17} />
        </button>
      </header>

      <div className="right-pane-scroll" {...menuTargets}>
        <section className="conversation-pins">
          {unpinError !== null ? (
            <div className="alert alert--error" role="alert">
              {unpinError}
            </div>
          ) : null}

          {error !== null ? (
            <div className="channel-members-state">
              <div className="alert alert--error" role="alert">
                {error}
              </div>
              <button className="button button--ghost" type="button" onClick={onRetry}>
                Try again
              </button>
            </div>
          ) : loading && pins === null ? (
            <p className="muted" role="status">
              Loading pinned messages…
            </p>
          ) : pins === null || pins.length === 0 ? (
            <div className="pins-empty">
              <PinIcon size={20} className="pins-empty-icon" />
              <p className="empty-title">No pinned messages yet</p>
              <p className="muted">
                {archived
                  ? "This Channel is archived. Nothing can be pinned."
                  : "Pin important messages from their menu to keep them easy to find."}
              </p>
            </div>
          ) : (
            <ul className="pins-list" data-testid="pins-list">
              {pins.map((pin) => {
                const author = resolveUser(pin.message.author);
                const pinnedBy = resolveUser(pin.pinnedBy);
                const jumpHref = pinJumpHref(conversationPath, pin);
                const isReply = pin.message.rootMessageId !== null;
                return (
                  <li
                    key={pin.message.id}
                    className="pin-card"
                    data-testid="pin-item"
                    data-message-id={pin.message.id}
                  >
                    <div
                      className="pin-card-head"
                      data-context-user-id={hasProfile(author.id) ? author.id : undefined}
                    >
                      <UserAvatar avatar={author.avatar} size="sm" />
                      <div className="pin-card-author">
                        <span className="pin-card-author-name">{author.displayName}</span>
                        <AuthorBadge authorId={author.id} messageId={pin.message.id} />
                        <time className="pin-card-time" dateTime={pin.message.createdAt}>
                          {formatMessageTimestamp(pin.message.createdAt)}
                        </time>
                        {pin.message.editedAt !== null ? (
                          <span className="message-edited">(edited)</span>
                        ) : null}
                        {isReply ? <span className="pin-reply-badge">Reply</span> : null}
                      </div>
                    </div>

                    {pin.message.body.length > 0 ? (
                      <div className="pin-card-body message-body message-body--markdown">
                        <MarkdownBody
                          body={pin.message.body}
                          mentions={pin.message.mentions}
                          channelMention={pin.message.channelMention}
                          currentUserId={currentUserId}
                        />
                      </div>
                    ) : null}

                    {pin.message.attachments.length > 0 ? (
                      <p className="pin-card-attachments muted">
                        <PaperclipIcon size={13} />
                        <span>
                          {pin.message.attachments.map((att) => att.filename).join(", ")}
                        </span>
                      </p>
                    ) : null}

                    <div className="pin-card-footer">
                      <span className="pin-card-meta">
                        Pinned by {pinnedBy.displayName} ·{" "}
                        <time dateTime={pin.pinnedAt}>{formatMessageTimestamp(pin.pinnedAt)}</time>
                      </span>
                      <div className="pin-card-actions">
                        <a
                          className="button button--ghost pin-action-link"
                          data-testid="pin-jump-button"
                          href={jumpHref}
                          onClick={(event) => handleSpaLinkClick(event, jumpHref, onNavigate)}
                        >
                          {isReply ? "Jump to reply" : "Jump to message"}
                        </a>
                        {archived ? null : (
                          <button
                            type="button"
                            className="button button--ghost pin-action-btn"
                            data-testid="pin-unpin-button"
                            aria-label={`Unpin message by ${author.displayName}`}
                            disabled={unpinningId !== null}
                            onClick={() => {
                              void handleUnpin(pin.message.id);
                            }}
                          >
                            {unpinningId === pin.message.id ? "Unpinning…" : "Unpin"}
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </aside>
  );
}
