import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import type { ChannelMention } from "../shared/api";
import { channelAlertSentence, type ChannelAudience } from "./channel-alert";
import { CloseIcon } from "./Icons";
import { usePresence } from "./presence";

export interface ChannelMentionDialogProps {
  mention: ChannelMention;
  audience: ChannelAudience;
  /** Whether it is sent later, and not now. */
  scheduled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Asks before a Message with `@channel` or `@here` is sent to a large Channel.
 * Cancel takes the initial focus so that a held or repeated Enter, which opened
 * it, cannot confirm.
 */
export function ChannelMentionDialog({
  mention,
  audience,
  scheduled,
  onConfirm,
  onCancel,
}: ChannelMentionDialogProps): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { isOnline } = usePresence();

  useEffect(() => {
    const before = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement) {
        before.focus();
      }
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onCancel]);

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <section
        className="profile-dialog channel-topic-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="channel-mention-title"
        aria-describedby="channel-mention-body"
        data-testid="channel-mention-dialog"
      >
        <header className="profile-dialog-header">
          <h2 id="channel-mention-title">{scheduled ? "Schedule" : "Send"} with @{mention}?</h2>
          <button
            className="icon-button profile-close-btn"
            type="button"
            aria-label="Close"
            onClick={onCancel}
          >
            <CloseIcon size={18} />
          </button>
        </header>
        <div className="channel-topic-form deactivate-member-form">
          <div id="channel-mention-body" className="deactivate-member-body">
            <p>{channelAlertSentence(mention, audience, isOnline)}</p>
          </div>
          <div className="channel-topic-actions">
            <span />
            <div className="channel-topic-actions-right">
              <button
                ref={cancelRef}
                type="button"
                className="button button--ghost"
                onClick={onCancel}
              >
                Cancel
              </button>
              <button type="button" className="button button--primary" onClick={onConfirm}>
                {scheduled ? "Schedule" : "Send"}
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>,
    document.body,
  );
}
