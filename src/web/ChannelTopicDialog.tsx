import { useEffect, useRef, useState } from "react";

import type { ChannelSummary } from "../shared/api";
import {
  CHANNEL_TOPIC_MAX_LENGTH,
  validateChannelTopicInput,
} from "../shared/validation";
import { ApiRequestError, updateChannelTopic } from "./api";
import { CloseIcon } from "./Icons";

export interface ChannelTopicDialogProps {
  channel: ChannelSummary;
  onClose: () => void;
  onUpdated: (channel: ChannelSummary) => Promise<void> | void;
  onSignedOut: () => void;
}

/**
 * Accessible modal for editing or clearing a Channel's topic (1-250 Unicode
 * code points, or empty to clear).
 */
export function ChannelTopicDialog({
  channel,
  onClose,
  onUpdated,
  onSignedOut,
}: ChannelTopicDialogProps): React.JSX.Element {
  const [draft, setDraft] = useState(channel.topic ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape" && !saving) {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose, saving]);

  const trimmedLength = Array.from(draft.trim()).length;

  async function saveTopic(rawValue: string | null): Promise<void> {
    if (saving) {
      return;
    }
    const validation = validateChannelTopicInput({ topic: rawValue });
    if (!validation.ok) {
      setError(validation.fields.topic ?? "Please enter a valid Channel topic.");
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await updateChannelTopic(channel.id, validation.values.topic);
      await onUpdated(result.channel);
      onClose();
    } catch (caught) {
      if (caught instanceof ApiRequestError) {
        if (caught.status === 401) {
          onSignedOut();
          return;
        }
        setError(caught.fields?.topic ?? caught.message);
      } else {
        setError("Could not update the Channel topic. Please try again.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <section
        className="profile-dialog channel-topic-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="channel-topic-dialog-title"
        data-testid="channel-topic-dialog"
      >
        <header className="profile-dialog-header">
          <h2 id="channel-topic-dialog-title">Edit topic for #{channel.slug}</h2>
          <button
            className="icon-button profile-close-btn"
            type="button"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </header>

        <form
          className="channel-topic-form"
          noValidate
          aria-busy={saving}
          onSubmit={(event) => {
            event.preventDefault();
            void saveTopic(draft);
          }}
        >
          {error !== null ? (
            <div className="alert alert--error" role="alert">
              {error}
            </div>
          ) : null}

          <label className="field-label" htmlFor="channel-topic-input">
            Channel topic
          </label>
          <textarea
            ref={inputRef}
            id="channel-topic-input"
            className="channel-topic-textarea"
            rows={3}
            value={draft}
            placeholder="Let everyone know what this Channel is for."
            disabled={saving}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby="channel-topic-hint"
            onChange={(event) => {
              setDraft(event.target.value);
              if (error !== null) {
                setError(null);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void saveTopic(draft);
              }
            }}
          />
          <p className="field-hint channel-topic-counter" id="channel-topic-hint">
            Leave blank to clear the topic. {trimmedLength}/{CHANNEL_TOPIC_MAX_LENGTH}
          </p>

          <div className="channel-topic-actions">
            {channel.topic !== null ? (
              <button
                type="button"
                className="button button--ghost"
                data-testid="clear-channel-topic-button"
                disabled={saving}
                onClick={() => {
                  void saveTopic(null);
                }}
              >
                Clear topic
              </button>
            ) : (
              <span />
            )}
            <div className="channel-topic-actions-right">
              <button
                type="button"
                className="button button--ghost"
                disabled={saving}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="button button--primary"
                data-testid="save-channel-topic-button"
                disabled={saving}
              >
                {saving ? "Saving…" : "Save topic"}
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
