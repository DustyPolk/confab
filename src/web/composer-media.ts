import { mediaTypeOf, validateAttachmentFilename } from "../shared/attachments";

const IMAGE_EXTENSION_BY_MEDIA_TYPE: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

const GENERIC_CLIPBOARD_NAME_PATTERN = /^(?:image|blob)(?:\.[a-z0-9]+)?$/i;

export interface TransferItemLike {
  readonly kind: string;
  readonly type: string;
  getAsFile(): File | null;
}

export interface ClipboardDataLike {
  readonly items?: ArrayLike<TransferItemLike> | null;
  readonly files?: ArrayLike<File> | null;
}

export interface DragDataTransferLike extends ClipboardDataLike {
  readonly types?: ArrayLike<string> | null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function extensionForImageMediaType(contentType: string): string {
  const mediaType = mediaTypeOf(contentType);
  const mapped = IMAGE_EXTENSION_BY_MEDIA_TYPE[mediaType];
  if (mapped !== undefined) {
    return mapped;
  }
  if (mediaType.startsWith("image/")) {
    const rawSubtype = mediaType.slice("image/".length).split("+", 1)[0] ?? "";
    const cleaned = rawSubtype.replace(/[^a-z0-9]/g, "");
    if (cleaned.length > 0 && cleaned.length <= 10) {
      return cleaned;
    }
  }
  return "png";
}

function isImageMediaType(contentType: string): boolean {
  return mediaTypeOf(contentType).startsWith("image/");
}

/**
 * Generates a deterministic UTC timestamped filename (`pasted-image-YYYYMMDD-HHMMSS.<ext>`)
 * for clipboard images whose browser-provided name is missing or generic.
 */
export function buildPastedImageFilename(
  contentType: string,
  now: Date = new Date(),
  duplicateIndex = 1,
): string {
  const year = String(now.getUTCFullYear()).padStart(4, "0");
  const month = pad2(now.getUTCMonth() + 1);
  const day = pad2(now.getUTCDate());
  const hours = pad2(now.getUTCHours());
  const minutes = pad2(now.getUTCMinutes());
  const seconds = pad2(now.getUTCSeconds());
  const suffix = duplicateIndex > 1 ? `-${duplicateIndex}` : "";
  const ext = extensionForImageMediaType(contentType);
  return `pasted-image-${year}${month}${day}-${hours}${minutes}${seconds}${suffix}.${ext}`;
}

/**
 * Returns true when a clipboard image filename is empty or a generic browser placeholder
 * (such as `image.png` or `blob`) that should be replaced with a timestamped name.
 */
export function isGenericClipboardImageName(filename: string): boolean {
  const trimmed = filename.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return GENERIC_CLIPBOARD_NAME_PATTERN.test(trimmed);
}

function normalizePastedImageFile(file: File, now: Date, generatedIndex: number): {
  file: File;
  generated: boolean;
} {
  const needsGeneratedName =
    isGenericClipboardImageName(file.name) || !validateAttachmentFilename(file.name).ok;
  if (!needsGeneratedName) {
    return { file, generated: false };
  }
  const filename = buildPastedImageFilename(file.type, now, generatedIndex);
  return {
    file: new File([file], filename, {
      type: file.type,
      lastModified: file.lastModified,
    }),
    generated: true,
  };
}

/**
 * Extracts pasted image `File`s from a `ClipboardEvent.clipboardData` payload,
 * replacing missing or generic browser names (`image.png`, `blob`) with a
 * deterministic `pasted-image-YYYYMMDD-HHMMSS.<ext>` filename. Returns `[]`
 * when the clipboard contains only text or non-image items so normal text paste
 * remains untouched.
 */
export function extractClipboardImageFiles(
  clipboardData: ClipboardDataLike | null | undefined,
  now: Date = new Date(),
): File[] {
  if (clipboardData === null || clipboardData === undefined) {
    return [];
  }

  const rawImages: File[] = [];
  if (clipboardData.items !== null && clipboardData.items !== undefined) {
    for (let index = 0; index < clipboardData.items.length; index += 1) {
      const item = clipboardData.items[index];
      if (item === undefined || item.kind !== "file") {
        continue;
      }
      const file = item.getAsFile();
      if (file === null) {
        continue;
      }
      if (isImageMediaType(item.type) || isImageMediaType(file.type)) {
        rawImages.push(file);
      }
    }
  }

  if (
    rawImages.length === 0 &&
    clipboardData.files !== null &&
    clipboardData.files !== undefined
  ) {
    for (let index = 0; index < clipboardData.files.length; index += 1) {
      const file = clipboardData.files[index];
      if (file !== undefined && isImageMediaType(file.type)) {
        rawImages.push(file);
      }
    }
  }

  let generatedCount = 0;
  return rawImages.map((file) => {
    const normalized = normalizePastedImageFile(file, now, generatedCount + 1);
    if (normalized.generated) {
      generatedCount += 1;
    }
    return normalized.file;
  });
}

/**
 * Returns true when an active drag operation carries files (ignoring text/link drags).
 */
export function hasDraggedFiles(dataTransfer: DragDataTransferLike | null | undefined): boolean {
  if (dataTransfer === null || dataTransfer === undefined) {
    return false;
  }
  if (dataTransfer.types !== null && dataTransfer.types !== undefined) {
    for (let index = 0; index < dataTransfer.types.length; index += 1) {
      if (dataTransfer.types[index] === "Files") {
        return true;
      }
    }
  }
  if (dataTransfer.files !== null && dataTransfer.files !== undefined && dataTransfer.files.length > 0) {
    return true;
  }
  if (dataTransfer.items !== null && dataTransfer.items !== undefined) {
    for (let index = 0; index < dataTransfer.items.length; index += 1) {
      if (dataTransfer.items[index]?.kind === "file") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts all dropped files of arbitrary media types from a `DragEvent.dataTransfer`.
 */
export function extractDroppedFiles(
  dataTransfer: DragDataTransferLike | null | undefined,
): File[] {
  if (dataTransfer === null || dataTransfer === undefined) {
    return [];
  }
  const files: File[] = [];
  if (dataTransfer.files !== null && dataTransfer.files !== undefined) {
    for (let index = 0; index < dataTransfer.files.length; index += 1) {
      const file = dataTransfer.files[index];
      if (file !== undefined) {
        files.push(file);
      }
    }
  }
  if (files.length > 0) {
    return files;
  }
  if (dataTransfer.items !== null && dataTransfer.items !== undefined) {
    for (let index = 0; index < dataTransfer.items.length; index += 1) {
      const item = dataTransfer.items[index];
      if (item !== undefined && item.kind === "file") {
        const file = item.getAsFile();
        if (file !== null) {
          files.push(file);
        }
      }
    }
  }
  return files;
}
