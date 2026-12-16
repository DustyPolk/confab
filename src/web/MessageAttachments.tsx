/**
 * Attachment rendering for Messages: inline previews for safe raster images
 * (PNG, JPEG, GIF, WebP) and download cards for every other file type
 * (including SVG and HTML). Images track loading/error state and fall back to a
 * download card when a preview cannot be loaded. Optimistic (local) entries
 * render non-clickable pending cards because pending Attachments are not
 * downloadable until the Message is sent.
 *
 * Downloads always go through `/api/attachments/:id`, which streams the bytes
 * with Conversation-access checks, `X-Content-Type-Options: nosniff`, and an
 * attachment/inline disposition; no public or presigned URL is ever rendered.
 */
import { useState } from "react";

import type { Attachment } from "../shared/api";
import {
  attachmentDownloadPath,
  formatAttachmentSize,
  isInlinePreviewContentType,
  mediaTypeOf,
} from "../shared/attachments";

function contentTypeLabel(contentType: string): string {
  return mediaTypeOf(contentType) || contentType || "file";
}

function AttachmentDownloadCard({
  attachment,
}: {
  attachment: Attachment;
}): React.JSX.Element {
  const href = attachmentDownloadPath(attachment.id);
  return (
    <a
      className="attachment-card"
      href={href}
      download={attachment.filename}
      data-testid="attachment-download-card"
      aria-label={`Download ${attachment.filename}`}
    >
      <span className="attachment-card-icon" aria-hidden="true">
        ↓
      </span>
      <span className="attachment-card-copy">
        <span className="attachment-filename">{attachment.filename}</span>
        <span className="attachment-meta">
          {contentTypeLabel(attachment.contentType)} · {formatAttachmentSize(attachment.byteSize)}
        </span>
      </span>
      <span className="attachment-card-action" aria-hidden="true">
        Download
      </span>
    </a>
  );
}

function AttachmentImage({ attachment }: { attachment: Attachment }): React.JSX.Element {
  const [previewState, setPreviewState] = useState<"loading" | "loaded" | "error">("loading");
  const href = attachmentDownloadPath(attachment.id);
  const caption = (
    <figcaption className="attachment-image-caption">
      <span className="attachment-filename">{attachment.filename}</span>
      <span className="attachment-meta">
        {contentTypeLabel(attachment.contentType)} · {formatAttachmentSize(attachment.byteSize)}
      </span>
      <a
        className="attachment-download-link"
        href={href}
        download={attachment.filename}
        aria-label={`Download ${attachment.filename}`}
      >
        Download
      </a>
    </figcaption>
  );

  if (previewState === "error") {
    return (
      <div className="attachment-preview-error" data-testid="attachment-preview-error">
        <p className="muted" role="status">
          Preview unavailable.
        </p>
        <AttachmentDownloadCard attachment={attachment} />
      </div>
    );
  }

  return (
    <figure
      className="attachment-image"
      data-testid="attachment-image"
      data-preview-state={previewState}
    >
      {previewState === "loading" ? (
        <p className="muted attachment-preview-loading" role="status">
          Loading preview…
        </p>
      ) : null}
      <img
        className="attachment-image-element"
        src={href}
        alt={`Preview of ${attachment.filename}`}
        loading="lazy"
        onLoad={() => {
          setPreviewState("loaded");
        }}
        onError={() => {
          setPreviewState("error");
        }}
        data-testid="attachment-image-element"
      />
      {caption}
    </figure>
  );
}

export interface MessageAttachmentsProps {
  attachments: readonly Attachment[];
  /** Optimistic local entries render non-clickable pending cards. */
  optimisticStatus?: "pending" | "failed" | null;
}

/** Renders one Message's Attachments, or nothing when there are none. */
export function MessageAttachments({
  attachments,
  optimisticStatus = null,
}: MessageAttachmentsProps): React.JSX.Element | null {
  if (attachments.length === 0) {
    return null;
  }
  return (
    <div
      className="message-attachments"
      role="group"
      aria-label="Attachments"
      data-testid="message-attachments"
    >
      {attachments.map((attachment) => (
        <div key={attachment.id} className="attachment-item">
          {optimisticStatus !== null ? (
            <div
              className="attachment-card attachment-card--pending"
              data-testid="attachment-pending-card"
              data-attachment-state={optimisticStatus}
            >
              <span className="attachment-card-icon" aria-hidden="true">
                {optimisticStatus === "failed" ? "!" : "↑"}
              </span>
              <span className="attachment-card-copy">
                <span className="attachment-filename">{attachment.filename}</span>
                <span className="attachment-meta">
                  {contentTypeLabel(attachment.contentType)} ·{" "}
                  {formatAttachmentSize(attachment.byteSize)} ·{" "}
                  {optimisticStatus === "failed" ? "Not sent" : "Sending…"}
                </span>
              </span>
            </div>
          ) : isInlinePreviewContentType(attachment.contentType) ? (
            <AttachmentImage attachment={attachment} />
          ) : (
            <AttachmentDownloadCard attachment={attachment} />
          )}
        </div>
      ))}
    </div>
  );
}
