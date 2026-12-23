/** Renaming and archiving a Channel, which any of its members may do. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { ChannelSummary } from "../shared/api";
import { CHANNEL_SLUG_MAX_LENGTH, validateRenameChannelInput } from "../shared/validation";
import { ApiRequestError, archiveChannel, renameChannel } from "./api";
import { CloseIcon } from "./Icons";

interface DialogProps {
  channel: ChannelSummary;
  onClose: () => void;
  /** Called once the change is made. */
  onChanged: () => Promise<unknown>;
  onSignedOut: () => void;
}

function useChange({ onClose, onChanged, onSignedOut }: DialogProps, fallback: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(change: () => Promise<unknown>): Promise<void> {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await change();
      await onChanged();
      onClose();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        onSignedOut();
        return;
      }
      setError(
        caught instanceof ApiRequestError ? (caught.fields?.slug ?? caught.message) : fallback,
      );
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

export function Dialog({
  title,
  testId,
  busy,
  onClose,
  children,
}: {
  title: string;
  testId: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}): React.JSX.Element {
  useEffect(() => {
    const before = document.activeElement;
    return () => {
      if (before instanceof HTMLElement && before.isConnected) {
        before.focus();
      }
    };
  }, []);
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <section
        className="profile-dialog channel-topic-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="channel-settings-title"
        data-testid={testId}
      >
        <header className="profile-dialog-header">
          <h2 id="channel-settings-title">{title}</h2>
          <button
            className="icon-button profile-close-btn"
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}

export function RenameChannelDialog(props: DialogProps): React.JSX.Element {
  const { channel, onClose } = props;
  const [draft, setDraft] = useState(channel.slug);
  const { busy, error, setError, run } = useChange(
    props,
    "Could not rename the Channel. Please try again.",
  );
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  function submit(): void {
    const validation = validateRenameChannelInput({ slug: draft });
    if (!validation.ok) {
      setError(validation.fields.slug ?? "Enter a valid Channel name.");
      input.current?.focus();
      return;
    }
    void run(() => renameChannel(channel.id, validation.values.slug));
  }

  return (
    <Dialog
      title={`Rename #${channel.slug}`}
      testId="rename-channel-dialog"
      busy={busy}
      onClose={onClose}
    >
      <form
        className="channel-topic-form"
        noValidate
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label htmlFor="rename-channel-input">Channel name</label>
          <input
            ref={input}
            id="rename-channel-input"
            type="text"
            value={draft}
            maxLength={CHANNEL_SLUG_MAX_LENGTH}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="done"
            readOnly={busy}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby={error !== null ? "rename-channel-error" : "rename-channel-hint"}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
          />
          <p className="field-hint" id="rename-channel-hint">
            Lowercase letters, digits, and hyphens. The name changes for everyone, and links with
            the old name keep working until another Channel takes it.
          </p>
          {error !== null ? (
            <p className="field-error" id="rename-channel-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" className="button button--primary" disabled={busy}>
              {busy ? "Renaming…" : "Rename"}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

export function ArchiveChannelDialog(props: DialogProps): React.JSX.Element {
  const { channel, onClose } = props;
  const { busy, error, run } = useChange(
    props,
    "Could not archive the Channel. Please try again.",
  );
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);

  return (
    <Dialog
      title={`Archive #${channel.slug}?`}
      testId="archive-channel-dialog"
      busy={busy}
      onClose={onClose}
    >
      <div className="channel-topic-form deactivate-member-form">
        <div className="deactivate-member-body">
          <p>
            It becomes read-only for everyone and leaves the sidebar. Its messages, notes,
            projects, and whiteboards stay, and can still be read and searched.
          </p>
          <p>Any member can restore it from the Archived list on the Channels page.</p>
          {error !== null ? (
            <p className="field-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button
              ref={cancel}
              type="button"
              className="button button--ghost"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={busy}
              onClick={() => void run(() => archiveChannel(channel.id))}
            >
              {busy ? "Archiving…" : "Archive"}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
