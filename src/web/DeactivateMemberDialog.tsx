import { useEffect, useRef } from "react";

import { CloseIcon } from "./Icons";

export interface DeactivateMemberDialogProps {
  displayName: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Modal confirmation before deactivating a Member. It reuses the Channel topic
 * dialog's shell (backdrop, `profile-dialog` panel, Escape and backdrop
 * dismissal). Cancel takes the initial focus so a stray Enter cannot confirm.
 */
export function DeactivateMemberDialog({
  displayName,
  onConfirm,
  onCancel,
}: DeactivateMemberDialogProps): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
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

  return (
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
        aria-labelledby="deactivate-member-title"
        aria-describedby="deactivate-member-body"
        data-testid="deactivate-member-dialog"
      >
        <header className="profile-dialog-header">
          <h2 id="deactivate-member-title">Deactivate {displayName}?</h2>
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
          <div id="deactivate-member-body" className="deactivate-member-body">
            <p>{displayName} is signed out and cannot sign in until an Admin reactivates them.</p>
            <p>
              They are removed from every private Channel. Reactivating them does not bring them
              back: a member of each private Channel must add them again.
            </p>
            <p>Their bots stop for good.</p>
            <p>A private Channel with no other members can never be opened again.</p>
            <p>Public Channels and direct message history are kept.</p>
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
              <button type="button" className="button button--danger" onClick={onConfirm}>
                Deactivate
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
