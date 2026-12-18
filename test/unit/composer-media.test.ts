import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_COUNT_ERROR,
  ATTACHMENT_EMPTY_ERROR,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_SIZE_ERROR,
  validateAttachmentCandidate,
} from "../../src/shared/attachments";
import {
  buildPastedImageFilename,
  extractClipboardImageFiles,
  extractDroppedFiles,
  hasDraggedFiles,
  isGenericClipboardImageName,
} from "../../src/web/composer-media";

describe("pasted image filename generation", () => {
  it("generates deterministic pasted-image-YYYYMMDD-HHMMSS.<ext> names in UTC for image MIME types", () => {
    const stamp = new Date("2026-07-04T09:05:03.000Z");

    expect(buildPastedImageFilename("image/png", stamp)).toBe("pasted-image-20260704-090503.png");
    expect(buildPastedImageFilename("image/jpeg", stamp)).toBe("pasted-image-20260704-090503.jpg");
    expect(buildPastedImageFilename("image/gif", stamp)).toBe("pasted-image-20260704-090503.gif");
    expect(buildPastedImageFilename("image/webp", stamp)).toBe("pasted-image-20260704-090503.webp");
    expect(buildPastedImageFilename("IMAGE/PNG; charset=binary", stamp)).toBe(
      "pasted-image-20260704-090503.png",
    );
    expect(buildPastedImageFilename("image/png", stamp, 2)).toBe(
      "pasted-image-20260704-090503-2.png",
    );
  });

  it("identifies missing and generic browser clipboard image names while preserving real filenames", () => {
    for (const generic of [
      "",
      "   ",
      "image.png",
      "IMAGE.JPG",
      "image.jpeg",
      "image.webp",
      "image.gif",
      "image",
      "blob",
      "blob.png",
    ]) {
      expect(isGenericClipboardImageName(generic), JSON.stringify(generic)).toBe(true);
    }

    for (const specific of [
      "screenshot-login.png",
      "architecture-diagram.webp",
      "photo_2026.jpg",
      "image-editor.png",
    ]) {
      expect(isGenericClipboardImageName(specific), JSON.stringify(specific)).toBe(false);
    }
  });
});

describe("clipboard image extraction", () => {
  it("extracts image files from clipboard items, normalizes generic names, and deduplicates multiple generic images", () => {
    const stamp = new Date("2026-12-18T14:22:09.000Z");
    const first = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
    const second = new File([new Uint8Array([4, 5, 6])], "", { type: "image/jpeg" });
    const named = new File([new Uint8Array([7, 8])], "diagram.webp", { type: "image/webp" });

    const files = extractClipboardImageFiles(
      {
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => first },
          { kind: "file", type: "image/jpeg", getAsFile: () => second },
          { kind: "file", type: "image/webp", getAsFile: () => named },
          {
            kind: "file",
            type: "application/pdf",
            getAsFile: () => new File(["pdf"], "doc.pdf", { type: "application/pdf" }),
          },
        ],
      },
      stamp,
    );

    expect(files.map((file) => ({ name: file.name, type: file.type, size: file.size }))).toEqual([
      { name: "pasted-image-20261218-142209.png", type: "image/png", size: 3 },
      { name: "pasted-image-20261218-142209-2.jpg", type: "image/jpeg", size: 3 },
      { name: "diagram.webp", type: "image/webp", size: 2 },
    ]);
  });

  it("ignores plain text paste and falls back to clipboardData.files when items is absent", () => {
    const stamp = new Date("2026-12-18T14:22:09.000Z");

    expect(
      extractClipboardImageFiles(
        {
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
          files: [],
        },
        stamp,
      ),
    ).toEqual([]);

    const fallbackFile = new File([new Uint8Array([9, 10])], "image.png", { type: "image/png" });
    const extracted = extractClipboardImageFiles({ files: [fallbackFile] }, stamp);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.name).toBe("pasted-image-20261218-142209.png");
  });

  it("produces pasted image candidates compatible with the existing 25 MB / 10-file Attachment validator", () => {
    const stamp = new Date("2026-12-18T14:22:09.000Z");
    const valid = extractClipboardImageFiles(
      { files: [new File([new Uint8Array([1, 2, 3, 4])], "image.png", { type: "image/png" })] },
      stamp,
    )[0]!;
    expect(validateAttachmentCandidate({ filename: valid.name, byteSize: valid.size }, 0)).toBeNull();
    expect(validateAttachmentCandidate({ filename: valid.name, byteSize: valid.size }, 10)).toBe(
      ATTACHMENT_COUNT_ERROR,
    );
    expect(
      validateAttachmentCandidate({ filename: valid.name, byteSize: ATTACHMENT_MAX_BYTES + 1 }, 0),
    ).toBe(ATTACHMENT_SIZE_ERROR);

    const empty = extractClipboardImageFiles(
      { files: [new File([], "image.png", { type: "image/png" })] },
      stamp,
    )[0]!;
    expect(validateAttachmentCandidate({ filename: empty.name, byteSize: empty.size }, 0)).toBe(
      ATTACHMENT_EMPTY_ERROR,
    );
  });
});

describe("drag-and-drop file detection and extraction", () => {
  it("detects file drags while ignoring plain-text or link drags", () => {
    expect(hasDraggedFiles({ types: ["Files"] })).toBe(true);
    expect(hasDraggedFiles({ types: ["text/plain", "Files"] })).toBe(true);
    expect(hasDraggedFiles({ types: ["text/plain", "text/html"] })).toBe(false);
    expect(hasDraggedFiles({ types: [] })).toBe(false);
    expect(hasDraggedFiles(null)).toBe(false);
    expect(
      hasDraggedFiles({
        types: [],
        files: [new File(["hi"], "note.txt", { type: "text/plain" })],
      }),
    ).toBe(true);
    expect(
      hasDraggedFiles({
        types: [],
        items: [{ kind: "file", type: "application/pdf", getAsFile: () => null }],
      }),
    ).toBe(true);
  });

  it("extracts dropped files of arbitrary media types from files or items fallback", () => {
    const textFile = new File(["notes"], "notes.txt", { type: "text/plain" });
    const pngFile = new File([new Uint8Array([1, 2])], "photo.png", { type: "image/png" });

    expect(extractDroppedFiles({ files: [textFile, pngFile] })).toEqual([textFile, pngFile]);
    expect(
      extractDroppedFiles({
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "text/plain", getAsFile: () => textFile },
        ],
      }),
    ).toEqual([textFile]);
    expect(extractDroppedFiles(null)).toEqual([]);
  });
});
