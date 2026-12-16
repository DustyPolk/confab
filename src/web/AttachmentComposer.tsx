/**
 * Composer Attachment controls shared by the Channel/DM composer and the
 * Thread Reply composer: a hidden multi-file input, per-file upload progress,
 * Retry/Remove controls, and clear client-side count/size/empty errors.
 *
 * The actual upload state lives in `useAttachmentDrafts`; this component is
 * presentational so both composers behave identically.
 */
import { formatAttachmentSize, mediaTypeOf } from "../shared/attachments";
import type { AttachmentDraftController, DraftAttachment } from "./use-attachment-drafts";

export interface AttachmentComposerProps {
  controller: AttachmentDraftController;
  /** Unique input id so Channel and Thread composers do not collide. */
  inputId: string;
  disabled?: boolean;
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
        <span className="attachment-draft-name">{item.filename}</span>
        <span className="attachment-draft-meta">
          {contentType} · {formatAttachmentSize(item.byteSize)}
        </span>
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

/** Attachment picker, error list, and pending draft rows for one composer. */
export function AttachmentComposer({
  controller,
  inputId,
  disabled = false,
}: AttachmentComposerProps): React.JSX.Element {
  return (
    <div className="attachment-composer">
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
      <div className="attachment-composer-actions">
        <label
          className={`button button--ghost attachment-picker${disabled ? " attachment-picker--disabled" : ""}`}
          htmlFor={inputId}
          aria-disabled={disabled ? "true" : undefined}
        >
          Attach files
        </label>
        <input
          id={inputId}
          className="attachment-file-input"
          type="file"
          multiple
          disabled={disabled}
          onChange={(event) => {
            const selected = Array.from(event.target.files ?? []);
            // Reset so selecting the same file again triggers another change.
            event.target.value = "";
            if (selected.length > 0) {
              controller.addFiles(selected);
            }
          }}
        />
        <span className="field-hint attachment-composer-hint">
          Up to 10 files, 25 MB each. Any file type is accepted.
        </span>
      </div>
    </div>
  );
}
