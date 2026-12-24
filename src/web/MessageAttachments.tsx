/**
 * Attachment rendering for Messages: inline previews for safe raster images
 * (PNG, JPEG, GIF, WebP), players for audio and video, and download cards for every other file type
 * (including SVG and HTML). Images track loading/error state and fall back to a
 * download card when a preview cannot be loaded. Optimistic (local) entries
 * render non-clickable pending cards because pending Attachments are not
 * downloadable until the Message is sent.
 *
 * Downloads always go through `/api/attachments/:id`, which streams the bytes
 * with Conversation-access checks, `X-Content-Type-Options: nosniff`, and an
 * attachment/inline disposition; no public or presigned URL is ever rendered.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import type { Attachment } from "../shared/api";
import {
  attachmentDownloadPath,
  attachmentPreviewPath,
  formatAttachmentSize,
  isInlinePreviewContentType,
  isPlayableAudioContentType,
  isPlayableVideoContentType,
  mediaTypeOf,
} from "../shared/attachments";
import { AttachmentVideo } from "./AttachmentVideo";
import { AudioPlayer } from "./AudioPlayer";
import { useConnection } from "./connection";
import { ExpandIcon } from "./Icons";
import { onMessageCommand } from "./context-menu/message-commands";
import { ImageLightbox } from "./ImageLightbox";
import { shownSize } from "./photo-preview-size";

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

function AttachmentAudio({ attachment }: { attachment: Attachment }): React.JSX.Element {
  // Nothing is asked before the server said who is signed in.
  const { opened } = useConnection();
  const { filename, voiceDurationMs } = attachment;
  const href = attachmentDownloadPath(attachment.id);
  const name = voiceDurationMs === undefined ? filename : "Voice message";
  return (
    <div className="attachment-audio" data-testid="attachment-audio">
      <AudioPlayer src={opened ? href : undefined} name={name} knownMs={voiceDurationMs} />
      <div className="attachment-audio-caption">
        <span className="attachment-filename">{name}</span>
        <span className="attachment-meta">{formatAttachmentSize(attachment.byteSize)}</span>
        <a
          className="attachment-download-link"
          href={href}
          download={filename}
          aria-label={`Download ${filename}`}
        >
          Download
        </a>
      </div>
    </div>
  );
}

function AttachmentCaption({ attachment }: { attachment: Attachment }): React.JSX.Element {
  return (
    <figcaption className="attachment-image-caption">
      <span className="attachment-filename">{attachment.filename}</span>
      <span className="attachment-meta">
        {contentTypeLabel(attachment.contentType)} · {formatAttachmentSize(attachment.byteSize)}
      </span>
      <a
        className="attachment-download-link"
        href={attachmentDownloadPath(attachment.id)}
        download={attachment.filename}
        aria-label={`Download ${attachment.filename}`}
      >
        Download
      </a>
    </figcaption>
  );
}

function AttachmentImage({
  attachment,
  onOpenLightbox,
}: {
  attachment: Attachment;
  onOpenLightbox?: (returnFocusTo: HTMLElement | null) => void;
}): React.JSX.Element {
  const [previewState, setPreviewState] = useState<"loading" | "loaded" | "error">("loading");
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The browser asks for an image at once, so it waits here until the server said who is signed in.
  const { opened, serverReached } = useConnection();
  const { id, preview } = attachment;
  const place = preview === undefined ? undefined : shownSize(preview);
  const src = preview === undefined ? attachmentDownloadPath(id) : attachmentPreviewPath(id);
  const isInteractive = previewState === "loaded" && onOpenLightbox !== undefined;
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
      {previewState === "loading" && (place === undefined || !serverReached) ? (
        <p className="muted attachment-preview-loading" role="status">
          {serverReached ? "Loading preview…" : "The preview needs a connection."}
        </p>
      ) : null}
      <div className="attachment-image-media">
        <img
          className={`attachment-image-element${isInteractive ? " attachment-image-element--interactive" : ""}`}
          src={opened ? src : undefined}
          // Keeps the place of the picture, so that nothing moves when it arrives.
          style={place && preview && { width: place.width, aspectRatio: `${preview.width} / ${preview.height}` }}
          alt={`Preview of ${attachment.filename}`}
          loading="lazy"
          onClick={
            isInteractive
              ? () => {
                  onOpenLightbox(triggerRef.current);
                }
              : undefined
          }
          onLoad={() => {
            setPreviewState("loaded");
          }}
          onError={() => {
            setPreviewState("error");
          }}
          data-testid="attachment-image-element"
        />
        {isInteractive ? (
          <button
            ref={triggerRef}
            type="button"
            className="attachment-image-open-btn"
            aria-label={`View ${attachment.filename} full size`}
            title="View full size"
            onClick={() => {
              onOpenLightbox(triggerRef.current);
            }}
          >
            <ExpandIcon size={14} />
          </button>
        ) : null}
      </div>
      <AttachmentCaption attachment={attachment} />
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
  const [lightbox, setLightbox] = useState<{
    index: number;
    returnFocusTo: HTMLElement | null;
  } | null>(null);

  const inlineImages = useMemo(
    () =>
      optimisticStatus === null
        ? attachments.filter((attachment) => isInlinePreviewContentType(attachment.contentType))
        : [],
    [attachments, optimisticStatus],
  );

  const { serverReached } = useConnection();
  const containerRef = useRef<HTMLDivElement>(null);
  const inlineImagesRef = useRef(inlineImages);
  inlineImagesRef.current = inlineImages;

  // Context-menu "Open" arrives as a command so image rows need no extra props.
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return undefined;
    }
    return onMessageCommand(container, (command) => {
      if (command.type !== "open-lightbox") {
        return;
      }
      const index = inlineImagesRef.current.findIndex((image) => image.id === command.attachmentId);
      if (index >= 0) {
        setLightbox({ index, returnFocusTo: document.activeElement as HTMLElement | null });
      }
    });
  }, []);

  useEffect(() => {
    if (lightbox !== null && inlineImages.length === 0) {
      setLightbox(null);
    }
  }, [inlineImages.length, lightbox]);

  if (attachments.length === 0) {
    return null;
  }
  return (
    <div
      ref={containerRef}
      className="message-attachments"
      role="group"
      aria-label="Attachments"
      data-testid="message-attachments"
      inert={!serverReached}
    >
      {attachments.map((attachment) => {
        const inlineIndex =
          optimisticStatus === null
            ? inlineImages.findIndex((candidate) => candidate.id === attachment.id)
            : -1;
        return (
          <div
            key={attachment.id}
            className="attachment-item"
            data-attachment-id={optimisticStatus === null ? attachment.id : undefined}
          >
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
            ) : inlineIndex >= 0 ? (
              <AttachmentImage
                attachment={attachment}
                onOpenLightbox={(returnFocusTo) => {
                  setLightbox({ index: inlineIndex, returnFocusTo });
                }}
              />
            ) : isPlayableAudioContentType(attachment.contentType) ? (
              <AttachmentAudio attachment={attachment} />
            ) : isPlayableVideoContentType(attachment.contentType) ? (
              <AttachmentVideo
                attachment={attachment}
                caption={<AttachmentCaption attachment={attachment} />}
                downloadCard={<AttachmentDownloadCard attachment={attachment} />}
              />
            ) : (
              <AttachmentDownloadCard attachment={attachment} />
            )}
          </div>
        );
      })}
      {lightbox !== null && inlineImages.length > 0 ? (
        <ImageLightbox
          images={inlineImages}
          initialIndex={lightbox.index}
          returnFocusTo={lightbox.returnFocusTo}
          onClose={() => {
            setLightbox(null);
          }}
        />
      ) : null}
    </div>
  );
}
