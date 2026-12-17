import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

const VIEWPORT_SIZE = 220;
const OUTPUT_SIZE = 512;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

export interface AvatarCropperProps {
  file: File;
  uploading: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (blob: Blob, contentType: string) => Promise<void>;
}

interface ImageDimensions {
  width: number;
  height: number;
}

interface DragOrigin {
  pointerId: number;
  startX: number;
  startY: number;
  originOffsetX: number;
  originOffsetY: number;
}

function clampOffset(
  offset: number,
  naturalSize: number,
  scale: number,
): number {
  const maxOffset = Math.max(0, (naturalSize * scale - VIEWPORT_SIZE) / 2);
  return Math.min(maxOffset, Math.max(-maxOffset, offset));
}

function exportCanvasBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Pure-canvas square Avatar cropper with pointer drag and zoom slider.
 * Exports a crisp 512x512 WebP (or PNG fallback) without external libraries.
 */
export function AvatarCropper({
  file,
  uploading,
  error,
  onCancel,
  onSave,
}: AvatarCropperProps): React.JSX.Element {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<ImageDimensions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);

  const imageRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<DragOrigin | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setDimensions(null);
    setLoadError(null);
    setZoom(MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
    imageRef.current = null;

    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) {
        return;
      }
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        setLoadError("Could not read this image. Try another PNG, JPEG, or WebP file.");
        return;
      }
      imageRef.current = img;
      setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      if (!cancelled) {
        setLoadError("Could not decode this image. Try another PNG, JPEG, or WebP file.");
      }
    };
    img.src = url;

    return () => {
      cancelled = true;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const baseScale = useMemo(() => {
    if (dimensions === null) {
      return 1;
    }
    return Math.max(VIEWPORT_SIZE / dimensions.width, VIEWPORT_SIZE / dimensions.height);
  }, [dimensions]);

  const effectiveScale = baseScale * zoom;

  const clampedOffset = useMemo(() => {
    if (dimensions === null) {
      return { x: 0, y: 0 };
    }
    return {
      x: clampOffset(offset.x, dimensions.width, effectiveScale),
      y: clampOffset(offset.y, dimensions.height, effectiveScale),
    };
  }, [dimensions, effectiveScale, offset.x, offset.y]);

  const handleZoomChange = useCallback(
    (nextZoom: number): void => {
      const clampedZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom));
      setZoom(clampedZoom);
      if (dimensions !== null) {
        const nextScale = baseScale * clampedZoom;
        setOffset((current) => ({
          x: clampOffset(current.x, dimensions.width, nextScale),
          y: clampOffset(current.y, dimensions.height, nextScale),
        }));
      }
    },
    [baseScale, dimensions],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (dimensions === null || uploading || exporting) {
        return;
      }
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originOffsetX: clampedOffset.x,
        originOffsetY: clampedOffset.y,
      };
      setDragging(true);
    },
    [clampedOffset.x, clampedOffset.y, dimensions, exporting, uploading],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId || dimensions === null) {
        return;
      }
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      setOffset({
        x: clampOffset(drag.originOffsetX + dx, dimensions.width, effectiveScale),
        y: clampOffset(drag.originOffsetY + dy, dimensions.height, effectiveScale),
      });
    },
    [dimensions, effectiveScale],
  );

  const handlePointerEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag !== null && drag.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
  }, []);

  async function handleConfirmCrop(): Promise<void> {
    const img = imageRef.current;
    if (img === null || dimensions === null || uploading || exporting) {
      return;
    }

    setExporting(true);
    setLoadError(null);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = OUTPUT_SIZE;
      canvas.height = OUTPUT_SIZE;
      const ctx = canvas.getContext("2d");
      if (ctx === null) {
        setLoadError("Your browser could not prepare the cropped image.");
        return;
      }

      const renderedWidth = dimensions.width * effectiveScale;
      const renderedHeight = dimensions.height * effectiveScale;
      const imageLeft = (VIEWPORT_SIZE - renderedWidth) / 2 + clampedOffset.x;
      const imageTop = (VIEWPORT_SIZE - renderedHeight) / 2 + clampedOffset.y;

      const sx = Math.max(0, -imageLeft / effectiveScale);
      const sy = Math.max(0, -imageTop / effectiveScale);
      const sw = Math.min(dimensions.width - sx, VIEWPORT_SIZE / effectiveScale);
      const sh = Math.min(dimensions.height - sy, VIEWPORT_SIZE / effectiveScale);

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

      let blob = await exportCanvasBlob(canvas, "image/webp", 0.92);
      let contentType = "image/webp";
      if (blob === null || blob.type !== "image/webp") {
        blob = await exportCanvasBlob(canvas, "image/png");
        contentType = "image/png";
      }
      if (blob === null || blob.size === 0) {
        setLoadError("Could not encode the cropped image.");
        return;
      }
      await onSave(blob, contentType);
    } finally {
      setExporting(false);
    }
  }

  const busy = uploading || exporting;
  const displayError = error ?? loadError;

  const renderedWidth = dimensions !== null ? dimensions.width * effectiveScale : VIEWPORT_SIZE;
  const renderedHeight = dimensions !== null ? dimensions.height * effectiveScale : VIEWPORT_SIZE;
  const imageLeft = (VIEWPORT_SIZE - renderedWidth) / 2 + clampedOffset.x;
  const imageTop = (VIEWPORT_SIZE - renderedHeight) / 2 + clampedOffset.y;

  return (
    <div className="avatar-cropper" data-testid="avatar-cropper">
      <div className="avatar-cropper-header">
        <h3>Crop your Avatar</h3>
        <p className="field-hint">Drag to reposition and use the slider to zoom.</p>
      </div>

      {displayError !== null ? (
        <div className="alert alert--error" role="alert">
          {displayError}
        </div>
      ) : null}

      <div className="avatar-cropper-stage">
        <div
          className={`avatar-cropper-viewport${dragging ? " avatar-cropper-viewport--dragging" : ""}`}
          data-testid="avatar-cropper-viewport"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        >
          {objectUrl !== null && dimensions !== null ? (
            <img
              className="avatar-cropper-image"
              src={objectUrl}
              alt="Avatar crop preview"
              draggable={false}
              style={{
                width: `${renderedWidth}px`,
                height: `${renderedHeight}px`,
                transform: `translate(${imageLeft}px, ${imageTop}px)`,
              }}
            />
          ) : (
            <span className="avatar-cropper-loading muted">Loading image…</span>
          )}
          <div className="avatar-cropper-guide" aria-hidden="true" />
        </div>

        <label className="avatar-cropper-zoom">
          <span className="avatar-cropper-zoom-label">
            Zoom
            <span className="avatar-cropper-zoom-value">{Math.round(zoom * 100)}%</span>
          </span>
          <input
            type="range"
            min={MIN_ZOOM}
            max={MAX_ZOOM}
            step={0.05}
            value={zoom}
            disabled={dimensions === null || busy}
            aria-label="Zoom"
            onChange={(event) => handleZoomChange(Number(event.target.value))}
          />
        </label>
      </div>

      <div className="avatar-cropper-actions">
        <button
          className="button button--ghost"
          type="button"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          className="button button--primary"
          type="button"
          disabled={dimensions === null || busy}
          onClick={() => {
            void handleConfirmCrop();
          }}
        >
          {busy ? "Saving avatar…" : "Save avatar"}
        </button>
      </div>
    </div>
  );
}
