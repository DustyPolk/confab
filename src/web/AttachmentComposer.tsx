import { useEffect, useState } from "react";

import { formatAttachmentSize, mediaTypeOf } from "../shared/attachments";
import { AudioPlayer } from "./AudioPlayer";
import { PaperclipIcon } from "./Icons";
import type { AttachmentDraftController, DraftAttachment } from "./use-attachment-drafts";

/** Plays what was recorded, from this device. */
function VoiceDraftPlayer({
  voice,
}: {
  voice: NonNullable<DraftAttachment["voice"]>;
}): React.JSX.Element {
  const { file, durationMs } = voice;
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <AudioPlayer src={src} name="Your voice message" knownMs={durationMs} />;
}

function DraftAttachmentRow({
  item,
  controller,
  disabled,
}: {
  item: DraftAttachment;
  controller: AttachmentDraftController;
  disabled: boolean;
}): React.JSX.Element {
  const contentType = mediaTypeOf(item.contentType) || item.contentType;
  return (
    <li
      className={`attachment-draft attachment-draft--${item.state}`}
      data-testid="attachment-draft"
      data-attachment-state={item.state}
      data-attachment-name={item.filename}
    >
      <span className="attachment-draft-icon" aria-hidden="true">
        {item.state === "uploaded" ? "✓" : item.state === "failed" ? "!" : "↑"}
      </span>
      <span className="attachment-draft-copy">
        <span className="attachment-draft-name">{item.voice === null ? item.filename : "Voice message"}</span>
        {item.voice === null ? (
          <span className="attachment-draft-meta">
            {contentType} · {formatAttachmentSize(item.byteSize)}
          </span>
        ) : (
          <VoiceDraftPlayer voice={item.voice} />
        )}
        {item.state === "uploading" ? (
          <span className="attachment-draft-progress-row">
            <progress
              className="attachment-progress"
              data-testid="attachment-draft-progress"
              max={100}
              value={item.progress}
              aria-label={`Uploading ${item.filename}`}
            />
            <span className="attachment-draft-status" role="status">
              Uploading… {item.progress}%
            </span>
          </span>
        ) : item.state === "uploaded" ? (
          <span
            className="attachment-draft-status attachment-draft-status--uploaded"
            role="status"
          >
            Uploaded
          </span>
        ) : (
          <span className="attachment-draft-status attachment-draft-status--failed" role="alert">
            {item.error ?? "Upload failed. Please try again."}
          </span>
        )}
      </span>
      <span className="attachment-draft-actions">
        {item.state === "failed" ? (
          <button
            className="message-action"
            type="button"
            aria-label={`Retry ${item.filename}`}
            disabled={disabled}
            onClick={() => {
              controller.retry(item.localId);
            }}
          >
            Retry
          </button>
        ) : null}
        <button
          className="message-action message-action--danger"
          type="button"
          aria-label={`Remove ${item.filename}`}
          disabled={disabled}
          onClick={() => {
            controller.remove(item.localId);
          }}
        >
          Remove
        </button>
      </span>
    </li>
  );
}

/** Pending Attachment drafts and upload errors rendered inside the Slack composer box. */
export function AttachmentDraftList({
  controller,
  disabled = false,
}: {
  controller: AttachmentDraftController;
  disabled?: boolean;
}): React.JSX.Element | null {
  if (controller.error === null && controller.attachments.length === 0) {
    return null;
  }
  return (
    <div className="attachment-composer-drafts">
      {controller.error !== null ? (
        <p className="field-error attachment-composer-error" role="alert">
          {controller.error}
        </p>
      ) : null}
      {controller.attachments.length > 0 ? (
        <ul className="attachment-draft-list" aria-label="Pending Attachments">
          {controller.attachments.map((item) => (
            <DraftAttachmentRow
              key={item.localId}
              item={item}
              controller={controller}
              disabled={disabled}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Compact Slack-style paperclip file-picker control for the composer footer. */
export function AttachmentPickerButton({
  controller,
  inputId,
  disabled = false,
}: {
  controller: AttachmentDraftController;
  inputId: string;
  disabled?: boolean;
}): React.JSX.Element {
  return (
    <>
      <label
        className={`composer-attach-label${disabled ? " composer-attach-label--disabled" : ""}`}
        htmlFor={inputId}
        title="Attach files (up to 10 files, 25 MB each)"
        aria-disabled={disabled ? "true" : undefined}
      >
        <PaperclipIcon size={16} />
        <span className="sr-only">Attach files</span>
      </label>
      <input
        id={inputId}
        className="attachment-file-input"
        type="file"
        multiple
        disabled={disabled}
        onChange={(event) => {
          const selected = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (selected.length > 0) {
            controller.addFiles(selected);
          }
        }}
      />
    </>
  );
}
