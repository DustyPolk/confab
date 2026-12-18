import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Attachment } from "../shared/api";
import {
  attachmentDownloadPath,
  formatAttachmentSize,
  mediaTypeOf,
} from "../shared/attachments";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, DownloadIcon } from "./Icons";

export interface ImageLightboxProps {
  images: readonly Attachment[];
  initialIndex: number;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

function clampIndex(index: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, length - 1));
}

/**
 * Keyboard-accessible full-size modal viewer for loaded inline raster image
 * Attachments. Streams images strictly through the existing authenticated
 * `/api/attachments/:id` endpoint with zero external URLs or CSP changes.
 */
export function ImageLightbox({
  images,
  initialIndex,
  returnFocusTo = null,
  onClose,
}: ImageLightboxProps): React.JSX.Element | null {
  const [currentIndex, setCurrentIndex] = useState(() => clampIndex(initialIndex, images.length));
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const total = images.length;
  const safeIndex = clampIndex(currentIndex, total);
  const current = images[safeIndex];
  const hasMultiple = total > 1;

  const goPrevious = useCallback((): void => {
    if (total <= 1) {
      return;
    }
    setCurrentIndex((index) => (index - 1 + total) % total);
  }, [total]);

  const goNext = useCallback((): void => {
    if (total <= 1) {
      return;
    }
    setCurrentIndex((index) => (index + 1) % total);
  }, [total]);

  useEffect(() => {
    setDimensions(null);
  }, [current?.id]);

  // Move focus into the modal on open and restore focus cleanly on unmount.
  useEffect(() => {
    const fallbackFocus =
      returnFocusTo ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closeButtonRef.current?.focus();
    return () => {
      if (fallbackFocus !== null && fallbackFocus.isConnected) {
        fallbackFocus.focus();
      }
    };
  }, [returnFocusTo]);

  // Capture-phase keyboard handling for Escape, ArrowLeft/ArrowRight, and Tab focus trapping.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "ArrowLeft" && total > 1) {
        event.preventDefault();
        goPrevious();
        return;
      }
      if (event.key === "ArrowRight" && total > 1) {
        event.preventDefault();
        goNext();
        return;
      }
      if (event.key === "Tab") {
        const dialog = dialogRef.current;
        if (dialog === null) {
          return;
        }
        const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (focusable.length === 0) {
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (first === undefined || last === undefined) {
          return;
        }
        if (event.shiftKey) {
          if (document.activeElement === first || !dialog.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [goNext, goPrevious, total]);

  if (current === undefined) {
    return null;
  }

  const href = attachmentDownloadPath(current.id);
  const contentType = mediaTypeOf(current.contentType) || current.contentType || "image";
  const metadataParts = [contentType, formatAttachmentSize(current.byteSize)];
  if (dimensions !== null) {
    metadataParts.push(`${dimensions.width} × ${dimensions.height}`);
  }

  return createPortal(
    <div
      className="image-lightbox-backdrop"
      data-testid="image-lightbox-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="image-lightbox-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={current.filename}
        data-testid="image-lightbox"
      >
        <header className="image-lightbox-header">
          <div className="image-lightbox-caption">
            <span className="image-lightbox-filename">{current.filename}</span>
            <span className="image-lightbox-meta">{metadataParts.join(" · ")}</span>
            {hasMultiple ? (
              <span className="image-lightbox-counter" aria-live="polite">
                {safeIndex + 1} / {total}
              </span>
            ) : null}
          </div>
          <div className="image-lightbox-actions">
            <a
              className="image-lightbox-download"
              href={href}
              download={current.filename}
              aria-label={`Download ${current.filename}`}
            >
              <DownloadIcon size={15} />
              <span>Download</span>
            </a>
            <button
              ref={closeButtonRef}
              type="button"
              className="image-lightbox-close"
              aria-label="Close image preview"
              title="Close (Esc)"
              onClick={onClose}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </header>

        <div className="image-lightbox-stage">
          {hasMultiple ? (
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-nav--prev"
              aria-label="Previous image"
              title="Previous image (←)"
              onClick={goPrevious}
            >
              <ChevronLeftIcon size={22} />
            </button>
          ) : null}

          <img
            key={current.id}
            className="image-lightbox-image"
            src={href}
            alt={current.filename}
            data-testid="image-lightbox-image"
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
          />

          {hasMultiple ? (
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-nav--next"
              aria-label="Next image"
              title="Next image (→)"
              onClick={goNext}
            >
              <ChevronRightIcon size={22} />
            </button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
