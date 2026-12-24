import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_COUNT_ERROR,
  ATTACHMENT_EMPTY_ERROR,
  ATTACHMENT_FILENAME_HEADER,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_PENDING_TTL_SECONDS,
  ATTACHMENT_SIZE_ERROR,
  MAX_ATTACHMENTS_PER_MESSAGE,
  attachmentContentDisposition,
  attachmentDownloadPath,
  attachmentExpiresAt,
  attachmentMaintenanceAt,
  decodeAttachmentFilenameHeader,
  encodeAttachmentFilenameHeader,
  formatAttachmentSize,
  isAttachmentExpired,
  isInlinePreviewContentType,
  isPlayableVideoContentType,
  mediaTypeOf,
  resolveUploadContentType,
  validateAttachmentCandidate,
  validateAttachmentFilename,
} from "../../src/shared/attachments";

describe("attachment limits and protocol constants", () => {
  it("matches the product limits", () => {
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(10);
    expect(ATTACHMENT_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(ATTACHMENT_MAX_BYTES).toBe(26_214_400);
    expect(ATTACHMENT_PENDING_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(ATTACHMENT_FILENAME_HEADER).toBe("X-Confab-Filename");
  });

  it("reports shared client/server error messages", () => {
    expect(ATTACHMENT_COUNT_ERROR).toBe("You can attach up to 10 files per message.");
    expect(ATTACHMENT_SIZE_ERROR).toBe("Attachments must be 25 MB or smaller.");
    expect(ATTACHMENT_EMPTY_ERROR).toBe("Attachments cannot be empty.");
  });
});

describe("attachment media types", () => {
  it("normalizes the media type and ignores parameters for classification", () => {
    expect(mediaTypeOf("image/PNG")).toBe("image/png");
    expect(mediaTypeOf("  text/plain ; charset=utf-8")).toBe("text/plain");
    expect(mediaTypeOf("Application/PDF")).toBe("application/pdf");
    expect(mediaTypeOf("not a media type")).toBe("");
    expect(mediaTypeOf("")).toBe("");
  });

  it("previews only safe raster images inline and treats SVG/HTML as downloads", () => {
    for (const contentType of [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "IMAGE/PNG",
      "image/jpeg; charset=binary",
    ]) {
      expect(isInlinePreviewContentType(contentType), contentType).toBe(true);
    }
    for (const contentType of [
      "image/svg+xml",
      "image/svg",
      "text/html",
      "application/xhtml+xml",
      "text/plain",
      "application/pdf",
      "application/octet-stream",
      "image/bmp",
      "image/jpg",
      "image/pngx",
      "",
    ]) {
      expect(isInlinePreviewContentType(contentType), contentType).toBe(false);
    }
  });

  it("plays the video that phones and browsers make, and no other type", () => {
    for (const type of ["video/mp4", "video/quicktime", "video/webm", "Video/MP4; codecs=avc1"]) {
      expect(isPlayableVideoContentType(type), type).toBe(true);
    }
    for (const type of ["video/x-msvideo", "video/", "text/html", "image/svg+xml", "audio/mp4", ""]) {
      expect(isPlayableVideoContentType(type), type).toBe(false);
    }
  });

  it("accepts valid upload content types and defaults missing ones to octet-stream", () => {
    expect(resolveUploadContentType(null)).toEqual({
      ok: true,
      value: "application/octet-stream",
    });
    expect(resolveUploadContentType("   ")).toEqual({
      ok: true,
      value: "application/octet-stream",
    });
    expect(resolveUploadContentType("image/PNG")).toEqual({ ok: true, value: "image/png" });
    expect(resolveUploadContentType("text/plain; charset=utf-8")).toEqual({
      ok: true,
      value: "text/plain; charset=utf-8",
    });
    expect(resolveUploadContentType("application/vnd.openxmlformats-officedocument." +
      "wordprocessingml.document")).toEqual({
      ok: true,
      value: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  });

  it("rejects malformed or oversized upload content types without echoing them", () => {
    for (const raw of [
      "not a media type",
      "text/",
      "/plain",
      "text/plain; charset",
      "text/plain; charset=",
      "text/plain; charset=\"unterminated",
      "text/plain\r\nX-Injected: yes",
      "SECRET_MEDIA_TYPE/" + "x".repeat(220),
    ]) {
      const result = resolveUploadContentType(raw);
      expect(result.ok, JSON.stringify(raw)).toBe(false);
      if (!result.ok) {
        expect(result.message).not.toContain("SECRET_MEDIA_TYPE");
        expect(result.message).not.toContain("Injected");
      }
    }
  });
});

describe("attachment filenames", () => {
  it("accepts ordinary and Unicode filenames and trims surrounding whitespace", () => {
    for (const filename of [
      "report.pdf",
      "My Photo (1).PNG",
      "résumé – 2026 ✅.pdf",
      "notes.txt",
      "file.tar.gz",
    ]) {
      expect(validateAttachmentFilename(filename), filename).toEqual({
        ok: true,
        value: filename,
      });
    }
    expect(validateAttachmentFilename("  report.pdf  ")).toEqual({
      ok: true,
      value: "report.pdf",
    });
  });

  it("rejects empty, path-like, control-character, and overlong filenames without echoing them", () => {
    for (const filename of [
      "",
      "   ",
      ".",
      "..",
      "a/b.txt",
      "a\\b.txt",
      "../secret.txt",
      "bad\nname.txt",
      "bad\u0000name.txt",
      "bad\tname.txt",
      "SECRET_NAME_" + "x".repeat(250),
    ]) {
      const result = validateAttachmentFilename(filename);
      expect(result.ok, JSON.stringify(filename)).toBe(false);
      if (!result.ok) {
        expect(result.message).not.toContain("SECRET_NAME");
      }
    }
    expect(validateAttachmentFilename(42 as unknown as string).ok).toBe(false);
    expect(validateAttachmentFilename(undefined as unknown as string).ok).toBe(false);
  });

  it("round-trips filenames through the upload header's percent encoding", () => {
    for (const filename of [
      "report.pdf",
      "My report (final) #1.pdf",
      "résumé – 2026 ✅.pdf",
      "100% done.txt",
    ]) {
      const encoded = encodeAttachmentFilenameHeader(filename);
      expect(encoded, filename).toMatch(/^[A-Za-z0-9%._~!*'()-]+$/);
      expect(decodeAttachmentFilenameHeader(encoded)).toEqual({ ok: true, value: filename });
    }
  });

  it("rejects missing, malformed, raw non-ASCII, and path-like filename headers", () => {
    for (const raw of [
      null,
      undefined,
      "",
      "   ",
      "%E0%A4%A",
      "..%2Fsecret.txt",
      "a%2Fb.txt",
      "raw-é.txt",
      "bad%0Aname.txt",
    ]) {
      const result = decodeAttachmentFilenameHeader(raw);
      expect(result.ok, JSON.stringify(raw)).toBe(false);
    }
  });
});

describe("attachment content disposition", () => {
  it("uses inline disposition for safe raster images and attachment for everything else", () => {
    expect(attachmentContentDisposition("photo.png", true)).toBe(
      `inline; filename="photo.png"; filename*=UTF-8''photo.png`,
    );
    expect(attachmentContentDisposition("notes.txt", false)).toBe(
      `attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`,
    );
    expect(attachmentContentDisposition("page.html", false)).toMatch(/^attachment; /);
    expect(attachmentContentDisposition("vector.svg", false)).toMatch(/^attachment; /);
  });

  it("encodes Unicode filenames and sanitizes the ASCII fallback against header injection", () => {
    expect(attachmentContentDisposition("résumé ✅.pdf", false)).toBe(
      `attachment; filename="r_sum_ _.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%9C%85.pdf`,
    );
    expect(attachmentContentDisposition("a b'c(d).txt", true)).toBe(
      `inline; filename="a b'c(d).txt"; filename*=UTF-8''a%20b%27c%28d%29.txt`,
    );
    const hostile = attachmentContentDisposition('evil"\\\r\nX-Injected: yes.txt', false);
    expect(hostile).not.toContain("\r");
    expect(hostile).not.toContain("\n");
    expect(hostile.startsWith("attachment; filename=\"evil____X-Injected: yes.txt\"; ")).toBe(true);
    expect(hostile).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("attachment download paths and size formatting", () => {
  it("builds an opaque attachment download path", () => {
    expect(attachmentDownloadPath("att_abc123")).toBe("/api/attachments/att_abc123");
    expect(attachmentDownloadPath("att_a b")).toBe("/api/attachments/att_a%20b");
  });

  it("formats byte sizes for download cards", () => {
    expect(formatAttachmentSize(0)).toBe("0 B");
    expect(formatAttachmentSize(1)).toBe("1 B");
    expect(formatAttachmentSize(1023)).toBe("1023 B");
    expect(formatAttachmentSize(1024)).toBe("1 KB");
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
    expect(formatAttachmentSize(10_240)).toBe("10 KB");
    expect(formatAttachmentSize(1_048_576)).toBe("1 MB");
    expect(formatAttachmentSize(1_572_864)).toBe("1.5 MB");
    expect(formatAttachmentSize(ATTACHMENT_MAX_BYTES)).toBe("25 MB");
    expect(formatAttachmentSize(123_456_789)).toBe("117.7 MB");
    expect(formatAttachmentSize(-5)).toBe("0 B");
  });
});

describe("pending attachment expiry arithmetic", () => {
  it("computes the 24-hour pending expiry from injected time", () => {
    expect(attachmentExpiresAt(1_700_000_000_000, ATTACHMENT_PENDING_TTL_SECONDS)).toBe(
      "2023-11-15T22:13:20.000Z",
    );
    expect(attachmentExpiresAt(0, 1_000)).toBe("1970-01-01T00:16:40.000Z");
  });

  it("treats an Attachment as expired at and after its expiry instant", () => {
    const expiresAt = "2026-12-17T12:00:00.000Z";
    const instant = Date.parse(expiresAt);
    expect(isAttachmentExpired(expiresAt, instant - 1)).toBe(false);
    expect(isAttachmentExpired(expiresAt, instant)).toBe(true);
    expect(isAttachmentExpired(expiresAt, instant + 1)).toBe(true);
    expect(isAttachmentExpired("not-a-date", instant)).toBe(true);
  });

  it("computes the next maintenance sweep instant from injected time", () => {
    expect(attachmentMaintenanceAt(1_000, 60)).toBe(61_000);
    expect(attachmentMaintenanceAt(1_000, 2)).toBe(3_000);
  });
});

describe("client-side attachment candidate validation", () => {
  it("accepts the 10th file and rejects the 11th with the count error", () => {
    const candidate = { filename: "report.pdf", byteSize: 1_024 };
    expect(validateAttachmentCandidate(candidate, 0)).toBeNull();
    expect(validateAttachmentCandidate(candidate, 9)).toBeNull();
    expect(validateAttachmentCandidate(candidate, 10)).toBe(ATTACHMENT_COUNT_ERROR);
    expect(validateAttachmentCandidate(candidate, 11)).toBe(ATTACHMENT_COUNT_ERROR);
  });

  it("rejects empty and over-25-MB files and accepts the exact boundary", () => {
    expect(validateAttachmentCandidate({ filename: "empty.txt", byteSize: 0 }, 0)).toBe(
      ATTACHMENT_EMPTY_ERROR,
    );
    expect(validateAttachmentCandidate({ filename: "empty.txt", byteSize: -1 }, 0)).toBe(
      ATTACHMENT_EMPTY_ERROR,
    );
    expect(
      validateAttachmentCandidate({ filename: "huge.bin", byteSize: ATTACHMENT_MAX_BYTES + 1 }, 0),
    ).toBe(ATTACHMENT_SIZE_ERROR);
    expect(
      validateAttachmentCandidate({ filename: "exact.bin", byteSize: ATTACHMENT_MAX_BYTES }, 0),
    ).toBeNull();
  });

  it("rejects invalid filenames after the count check", () => {
    expect(validateAttachmentCandidate({ filename: "a/b.txt", byteSize: 10 }, 0)).toMatch(
      /path separators/i,
    );
    expect(validateAttachmentCandidate({ filename: "", byteSize: 10 }, 0)).toMatch(/filename/i);
    expect(validateAttachmentCandidate({ filename: "", byteSize: 0 }, 10)).toBe(
      ATTACHMENT_COUNT_ERROR,
    );
  });
});
